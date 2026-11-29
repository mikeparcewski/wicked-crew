/**
 * wicked-crew-api-types — the wire contract of the wicked-crew daemon.
 *
 * One definition of every shape that crosses the daemon's HTTP/WS boundary:
 * the `/api/v1` JSON responses and request bodies, and the CoreEvent frames
 * delivered verbatim over `/ws`. BOTH sides compile against this package —
 * the daemon's route layer (via `packages/crew/src/core/types.ts`, which
 * re-exports it) and the studio SPA (via `packages/studio/src/api/types.ts`,
 * likewise a re-export) — replacing the hand-copied mirror the studio used to
 * carry, which could drift from the daemon silently (task #84).
 *
 * Rules of this package:
 * - WIRE SHAPES ONLY. Engine-internal types (`LaunchRunInput`) and runtime
 *   constants stay in `packages/crew/src/core/types.ts`.
 * - ZERO RUNTIME. This is a `.d.ts`-only package with no JavaScript; import it
 *   with `import type` exclusively. The `exports` map deliberately offers only
 *   a `types` condition, so a value import fails loudly at resolution time.
 * - FORWARD-ADDITIVE. Optional/index-signature fields keep the shapes additive:
 *   a newer daemon that adds fields still parses in an older studio, and new
 *   CoreEvent variants pass through event switches untouched (DES-STUDIO-001
 *   §5.1). No `any` at the boundary — unknown-typed fields are narrowed at use.
 * - STAMPED ONCE PER TRAIN. A change here tags what it adds `(api-types next)`
 *   and leaves the package version, crew's caret on it and package-lock.json
 *   alone. The train's crew version PR runs `npm run stamp:api-types -- <X.Y.Z>`,
 *   which writes the number in every place. CI on the version PR and the
 *   release workflows run `npm run stamp:api-types -- --check` (see the
 *   package README).
 *
 * The shapes mirror wicked-core's serde representation (wicked-core/src/domain.rs,
 * repo.rs, scope.rs) — the daemon passes most of them through verbatim.
 * Drift guard: `packages/crew/tests/wire-contract.test.ts` fails to compile if
 * the daemon's produced types stop satisfying this contract.
 */

// ── Identity / actor contract (task #88, locked decision #6) ───────────────────

/** What kind of principal an actor is: a person (OAuth/OIDC or local operator), a workload, or an internal process. */
/**
 * Who acted. `plugin` (program DES-PLUGIN-EVENTS §3.4; spike 3): a studio plugin acting as itself, id
 * `plugin:<id>@<version>`. Its trust is never above `observer` (read-only), and its only write is to its own section of
 * a run's working document — never as a person, and never a gate, a launch or a steer.
 */
export type ActorKind = 'human' | 'agent' | 'system' | 'plugin';

/**
 * The minimal trust ladder: `admin` > `operator` > `observer`.
 *
 * - `observer` — read-only: every GET, and the `/ws` event stream.
 * - `operator` — does the work: launch/steer/cancel runs, answer gates and
 *   elicitations, open chats and terminals, register repos and workflows.
 * - `admin` — governs the system: governance writes (policies/rules),
 *   settings writes, and project archive/restore.
 *
 * Deliberately minimal and enumerated here rather than per-route: unknown
 * mutating routes default to `operator`, reads to `observer` (docs/auth.md).
 */
export type TrustLevel = 'observer' | 'operator' | 'admin';

/**
 * The ONE actor shape every authenticated (or implicitly local) request carries
 * — replacing free-text actor strings, which any caller could spoof. In local
 * no-auth mode every request acts as `{id:"local", kind:"human", trust:"admin"}`
 * (full trust), so downstream consumers never branch on "was there auth".
 */
export interface Actor {
  /** Stable principal id (token-file `actor.id`, or an OIDC subject once that seam lands). */
  id: string;
  kind: ActorKind;
  trust: TrustLevel;
}

/** `GET /whoami` — the actor this request authenticated as, and the daemon's auth mode. */
export interface WhoAmI {
  actor: Actor;
  /** `required` (team/hosted: bearer token mandatory) | `off` (local loopback default). */
  authMode: 'required' | 'off';
}

/**
 * One line of the daemon's append-only audit trail (`GET /audit`): who did what,
 * to which run, when. Written crew-side because the engine's `LaunchOptions`
 * carries no actor field — this is the system of record for "who approved that
 * gate" / "who launched that run".
 */
export interface AuditEntry {
  /** Unix millis. */
  ts: number;
  /** Dotted verb, e.g. `run.launched`, `gate.decided`, `governance.policy.upserted`. */
  action: string;
  actor: Actor;
  /** The run the action addressed, when it addressed one. */
  runId?: string;
  /** Action-specific fields (`approve`, `amend`, ids, …). */
  detail?: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * `GET /audit`'s query (api-types 0.43.0 adds `since`). Every filter is optional and they
 * compose (AND); an empty value is absent. A malformed `limit` or `since` answers 400.
 */
export interface AuditQuery {
  runId?: string;
  action?: string;
  /** Max entries returned, newest first. Default 200, capped at 1000. */
  limit?: number;
  /**
   * Inclusive lower bound on {@link AuditEntry.ts} (unix MILLIS): keep entries with
   * `ts >= since`. Applied before `limit`. The "while you were away" read: a skin passes the
   * operator's last-visit instant and gets what happened since, including `system` actors'
   * actions (the stall watchdog's `run.stall.*` entries).
   */
  since?: number;
}

/** `GET /audit` — newest first, filterable by {@link AuditQuery} (`?runId=` / `?action=` / `?limit=` / `?since=`). */
export interface AuditPage {
  entries: AuditEntry[];
}

/** Run-level lifecycle status (`SessionStatus`, snake_case serde token). */
export type SessionStatus =
  | 'planning'
  | 'distributing'
  | 'executing'
  | 'awaiting_human'
  | 'completed'
  | 'cancelled'
  | 'failed';

/** Per-unit lifecycle status (`UnitStatus`). */
export type UnitStatus = 'pending' | 'distributed' | 'done' | 'rejected';

/** The methodology stage badge on a unit (`StageKind`). */
export type StageKind = 'recon' | 'build' | 'review' | 'test';

/** Collection-scope mode (`EntityMode`). */
export type EntityMode = 'shared' | 'isolated';

/** Human-confirm gate policy. serde: `None`→"none", `All`→"all", `Before(n)`→{ before: n }. */
export type HumanConfirm = 'none' | 'all' | { before: number };

/**
 * Why a CLI was assigned to a unit (`RoutingInfo`, internally tagged on `method`).
 *
 * `teamed` (wicked-core#590 S5) is what every seated unit of a new run carries: the engine no
 * longer convenes a council to route, it picks the first eligible seat the unit's skills admit, in
 * roster order (`winner`), and the evaluator ≠ creator fence then moves a review/test unit off a
 * builder seat (`evaluator_distinct`, whose `was` is the teamed pick). `council` and `degraded` are
 * no longer produced; they stay because a recorded run's units carry them.
 */
export type RoutingInfo =
  /**
   * `seated` is the seats CONVENED — the denominator `returned` must be read against.
   * Unknown on a run recorded by an engine older than the quorum fix; unknown means exactly that,
   * never "equal to `returned`" (FINDING-026 D).
   *
   * `number | null` AND optional because unknown arrives in both shapes and neither is under this
   * file's control: the engine serializes the artifact's `Option<u32>` as an explicit `null` (no
   * `skip_serializing_if`, so the routing artifact and the event stream agree on one spelling of
   * unknown), while a payload from before the field existed at all simply has no key. Read it with
   * `== null`, which covers both — `=== undefined` silently misses the null case, which is the one
   * the live API actually sends.
   */
  | {
      method: 'council';
      winner: string;
      agreement_pct: number;
      returned: number;
      seated?: number | null;
      dissent: number;
    }
  | { method: 'degraded'; reason: string }
  | { method: 'evaluator_distinct'; winner: string; was: string }
  | { method: 'tool' }
  | { method: 'teamed'; winner: string };

/**
 * `GET /health` (api-types 0.37.0 — the shape was previously undeclared here; `status`,
 * `version` and `ping` are unchanged since 0.1). `capabilities` (additive) names what the
 * running daemon + its engine addon can actually do, so a client never promises a behaviour the
 * deployment cannot keep:
 *   - `deliverGate` — the engine pauses before the composed `deliver` phase pushes and opens the
 *     PR unless the launch said `deliverGate: 'auto'` (F-E2E-030; wicked-core-ts ≥ 0.7.24).
 *     `false` (or the whole object absent — a daemon before 0.7.33) ⇒ delivery follows verify
 *     UNATTENDED; a composer must say so instead of promising a gate, and must not send
 *     `deliverGate` (an older daemon's launch schema rejects it).
 *   - `revisesPr` (api-types 0.38.0, additive) — the daemon accepts `LaunchRunBody.revisesPr`
 *     (crew#550). Absent or `false` ⇒ a composer must NOT send it (an older daemon's launch
 *     schema rejects it with a 400) and says "this daemon cannot revise a PR" instead.
 *
 * The object is the named {@link HealthCapabilities} since 0.38.0 — the same shape 0.37.0 declared
 * inline, so nothing a 0.37.0 client compiled against moves.
 */
export interface HealthResponse {
  status: string;
  version: string;
  /** The engine actor's answer (`"ok"`), or `"busy"` when the actor did not answer within ~1 s
   *  (crew#471): the daemon serves while the engine is occupied — a large launch is planning. */
  ping: string;
  capabilities?: HealthCapabilities;
  /**
   * Blockers the daemon reports while it still SERVES (additive; wicked-core#411 / wicked-crew#497).
   * One kind today — `state-home.unregistered`: the daemon's state home holds an entry the worker
   * Read fence cannot classify, so every governed launch would be refused and `POST /runs` answers
   * **409** `state_home_unregistered` until it is gone (`GET /diagnostics.stateHome` has the
   * detail). ABSENT when there is nothing to say, and on a daemon before this field. A composer
   * shows it as the blocker it is; `status` stays `ok` — the daemon is up, it refuses to launch.
   */
  warnings?: HealthWarning[];
  /**
   * The BASE skill posture for the NEXT launch (crew#554; additive) — what a composer's confirm
   * line renders as `discipline skill: <name> gen N` (or `MISSING — runs will be refused at
   * intake` under `baseSkillPolicy: 'require'`, `MISSING — runs proceed without it` under
   * `'warn'`). `null` when the setting is off or the skills seam is disabled; absent on a daemon
   * before this field. Cached by the daemon — reading it costs no I/O.
   */
  baseSkill?: BaseSkillPosture | null;
}

/**
 * `GET /health.capabilities` (api-types 0.38.0 — named; 0.37.0 declared the same shape inline on
 * {@link HealthResponse}). What the running daemon + its engine addon can actually do; every key
 * is a promise the deployment keeps, so a client reads it before offering the behaviour.
 */
export interface HealthCapabilities {
  /** See {@link HealthResponse} — the engine's deliver gate exists (wicked-core-ts ≥ 0.7.24). */
  deliverGate: boolean;
  /**
   * (DES-ASK-TEAM-CHAT-001 §5.1; api-types 0.92.0) An ask starts a PATH: `POST /chats` resolves
   * eligibility and warms nothing, the first `POST /chats/:id/messages` launches one team run
   * (one PA, picked at random among the eligible seats unless `primary` names one; a reviewer
   * member), later messages continue it, and the reply is the PA's `step.completed` output. The
   * whole behaviour contract — launch, continue, output review — needs wicked-core-ts ≥ 0.7.38;
   * ABSENT or `false` means this daemon still fans a send out to every warm seat.
   */
  askPath?: boolean;
  /**
   * `LaunchRunBody.revisesPr` is accepted (crew#550; crew ≥ 0.7.36). ABSENT on a daemon before
   * the field — read as `false`: do not send `revisesPr` to such a daemon.
   * NOTE (crew#662): this CAPABILITY flag is a boolean; the LAUNCH field of the same name,
   * `LaunchRunBody.revisesPr`, is the pull request NUMBER (a positive integer) — never `true`.
   */
  revisesPr?: boolean;
  /**
   * `LaunchRunBody.chatId` is accepted (crew#619; crew ≥ 0.7.39). ABSENT on a daemon before
   * the field — read as `false`: do not send `chatId` to such a daemon.
   */
  chatIdOnLaunch?: boolean;
  /**
   * `InteractiveDocCreateRequest.clisJson` (and the same field on demo/video and testing bodies)
   * is accepted (crew#631; crew ≥ 0.7.40). ABSENT on a daemon before the field — omit `clisJson`
   * on such a daemon.
   */
  seatChipOnCreate?: boolean;
  /**
   * `AgentSession.chat_id` is served on every run launched from a chat, terminal ones included
   * (C1; crew ≥ the release carrying api-types 0.71.0). ABSENT on a daemon before the field — read
   * as `false`: group such a daemon's runs one session per run.
   */
  runChatId?: boolean;
  /**
   * (crew#825; additive) `LaunchRunBody.excludeLinkedIssues` is accepted and
   * `POST /linked-issues/preview` is served. ABSENT on an older daemon — read as `false`: do not
   * send the field (its strict launch schema 400s on it) and do not call the preview.
   */
  linkedIssuesExclude?: boolean;
  /**
   * (api-types 0.187.0, DES-PM-001 PM-1) This daemon serves project-management sources: the `pm` registration field,
   * the human-only `/tracker-links` routes (and `/tracker-links/issues`), `GET /sources/:name/trackers`, the tracker
   * set in linked issues (`LinkedIssuesPreviewBody.projectId`), and `/runs/:id/tracker-actions`. Absent = none of it.
   */
  trackerLinks?: boolean;
  /**
   * Repo-bound runs get an EVIDENCE ROOT for walkthroughs (WT-W1, api-types 0.74.0): the engine
   * addon takes `LaunchOptions.evidenceRoot` (wicked-core-ts ≥ 0.7.35), so a walkthrough step on a
   * run launched now can record and pass. `GET /runs/:id/walkthrough` answers on every daemon that
   * has the field. ABSENT or `false` — a walkthrough step on this daemon's runs fails closed.
   */
  walkthroughRoots?: boolean;
  /**
   * (crew ≥ 0.9.0; wicked-core#850) `LaunchRunBody.reducedAssurance` is accepted, a one-CLI
   * full-assurance launch answers `LaunchRunResponse.assuranceNotice`, delivery enforces `qe_acceptance` ({@link QeAcceptanceRefusal}) and gate / delivery responses carry
   * receipts. ABSENT on an older daemon — do not send the field (its strict schema 400s on it).
   */
  reducedAssurance?: boolean;
  /**
   * (api-types 0.231.0, DES-STANDIN-001 §4) The stand-in choice: a launch whose roster cannot check the job
   * independently is refused `409 stand_in_choice` ({@link StandInChoiceRefusal}) or `409 no_usable_helper`
   * ({@link NoUsableHelperRefusal}) before anything is created, `LaunchRunBody.standIns` and
   * `SystemSettings.standInReview` are accepted, and a `stand_in_needed` gate takes `use_stand_ins`. ABSENT on an
   * older daemon: do not send the fields (its strict schemas 400 on them).
   */
  standIns?: boolean;
  /**
   * (api-types 0.106.0) `LaunchRunBody.skipQeAcceptance` / `forceQeAcceptance` are accepted (the
   * installed addon carries the QE acceptance decision, wicked-core-ts >= 0.7.49), and receipts
   * carry `qe`. ABSENT on an older daemon — do not send the fields (its strict schema 400s on them).
   */
  qeAcceptanceOverride?: boolean;
  /**
   * (api-types 0.120.0) The daemon's QE acceptance setting ({@link SystemSettings.qeAcceptance}):
   * `'required'` (the default) or `'off'` — every launch of a workflow that requires QE acceptance,
   * and that neither skips nor forces it, is skipped with a reason naming the setting (labelled on
   * the run, every gate and the delivery); launches the engine takes without crew excepted (see the
   * setting). ABSENT on an
   * older daemon — read as `'required'`.
   */
  qeAcceptance?: 'required' | 'off';
  /**
   * (api-types 0.128.0) `LaunchRunBody.primary` is accepted: a launch may name the seat that leads
   * the run. ABSENT on an older daemon — do not send the field (its strict schema 400s on it).
   */
  launchPrimary?: boolean;
  /**
   * (api-types 0.136.0, DES-SYSTEM-VIEW) `GET /system` is served: the Nerve Center snapshot
   * ({@link SystemSnapshot}). ABSENT on an older daemon — show the older Health cards instead.
   */
  system?: boolean;
  /**
   * (api-types 0.140.0) `GET /system.attention[]` follows the one "needs you" rule (root causes with
   * `blockedRunIds`, `kind`, `waitedSince`, ranked by impact) and the snapshot carries
   * `unresolved[]` + `toReview`; `POST /runs/:id/resolve` is served. A skin shows
   * `attention.length` as its "needs you" number only when this is true; ABSENT on an older daemon,
   * which keeps its own fold.
   */
  attentionRanked?: boolean;
  /**
   * (api-types 0.137.0, DES-SYSTEM-CHAT) The chat history is served: `GET /chats` carries `items` +
   * `nextCursor`, `GET /chats/:id/messages` reopens a chat, `POST /chats/:id/close` ends one and keeps
   * its history. ABSENT on an older daemon — hide the past-chats rail.
   */
  chatList?: boolean;
  /**
   * (api-types 0.137.0) `POST /chats/:id/attachments` and `ChatMessageBody.attachments` are served.
   * ABSENT on an older daemon — hide upload.
   */
  chatAttachments?: boolean;
  /**
   * (api-types 0.141.0, crew#1157) The read-only workflows `ChatOpenBody.workflow` runs on this
   * daemon's engine — `['analyze']` on a core-ts that carries the built-in `analyze` preset, `[]` on
   * one that does not. ABSENT on an older daemon (its strict schema refuses `workflow`): open a plain
   * chat instead.
   */
  chatWorkflows?: string[];
  /**
   * (api-types 0.145.0) The default evals are served: `GET /testing/default-evals/suites`,
   * `POST /testing/default-evals/run` and `GET /testing/default-evals[/:id]` (api-types 0.143.0).
   * ABSENT on an older daemon — read as `false`: probe the route or hide the default-evals view.
   */
  defaultEvals?: boolean;
  /**
   * (api-types 0.145.0) The run insights are served: `GET /insights` and
   * `POST /insights/recommendations/:id/{accept,dismiss}`. ABSENT on an older daemon — read as
   * `false`: hide the Insights link.
   */
  insights?: boolean;
  /**
   * (api-types 0.145.0) The workflow schedules are served: `GET /schedules`,
   * `PUT|DELETE /schedules/:id` and `POST /schedules/:id/run`. ABSENT on an older daemon — read as
   * `false`: hide the schedules view.
   */
  schedules?: boolean;
  /**
   * (api-types 0.148.0, power mode spike 3) A run's working document is served: `GET|POST /runs/:id/working-doc`
   * and `POST /runs/:id/working-doc/versions` ({@link WorkingDocView}). ABSENT on an older daemon — read as `false`.
   */
  workingDoc?: boolean;
  /** (api-types 0.211.0, crew#1512) `GET /runs/:id/gate` carries {@link GateInfo.actions} — every answer the open gate
   *  takes, from the engine. `false` on an engine without the read; ABSENT on an older daemon. */
  gateActions?: boolean;
  /**
   * (api-types 0.149.0, power mode) The engine runs POWER MODE: `LaunchRunBody.power`, `GET|POST /runs/:id/power`,
   * `POST /runs/:id/rigor`, `POST /runs/:id/power/pause`, `GET /runs/:id/bus` ({@link RunBusPage}),
   * `AgentSession.power` ({@link PowerState}) and the power frames ({@link PowerEvent}).
   * ABSENT on an older daemon: read as `false` and hide the switch.
   */
  powerMode?: boolean | undefined;
  /**
   * (api-types 0.188.0, crew#1139) A `plan_approval` approval carries the operator's note: `GateDecision.amend`
   * on `{approve: true}` or `{approve: true, plan}` at a plan gate lands on the first creator step the plan
   * releases (else its first step) as `unitReworkAmended`. ABSENT or `false` (an engine without it refuses the
   * note): offer no note field on the plan card.
   */
  planGateNote?: boolean | undefined;
  /**
   * (api-types 0.156.0, DES-VOICE) Voice mode's routes are served: `GET /voice/status`, `POST|DELETE /voice/model`,
   * `POST /voice/transcribe` and `GET|PUT /voice/dashboard`. Whether transcription can run NOW (the engine and
   * the model are on this machine) is {@link VoiceStatus.ready}. ABSENT on an older daemon: read as `false`.
   */
  voice?: boolean;
  /**
   * (api-types 0.168.0) `GET /workflows/catalog` is served: the categorised workflow catalog with the
   * requesting operator's usage ({@link WorkflowCatalogResponse}). ABSENT on an older daemon: read as `false`.
   */
  workflowCatalog?: boolean;
  /** (api-types 0.192.0, DES-CATALOG-002 §4.1) `GET /workflows/catalog?v=2` is served ({@link WorkflowCatalogV2Response}).
   *  ABSENT on an older daemon: read as `false`. */
  workflowCatalogV2?: boolean;
  /** (api-types 0.192.0) `POST /workflows/catalog/detect` is served ({@link ShapeGuess}). ABSENT: read as `false` (not
   *  served by this release: detection lands with the chat statement's routing; send `by: 'person'` shapes). */
  detectShape?: boolean;
  /** (api-types 0.192.0) Every launch route takes `shape` ({@link LaunchShape}). ABSENT: send none. */
  launchShape?: boolean;
  /** (api-types 0.192.0) `POST /runs/:id/reshape` is served ({@link ReshapeRunBody}). ABSENT: read as `false`. */
  reshapeRun?: boolean;
  /**
   * (api-types 0.192.0, DES-CATALOG-002 §4.6) Job proposals: `POST /chats/:id/proposals` and `POST /chats {seed}`, the
   * `job` kind with its conversational fields, revisions and the `revising` hold, and plan-gate answers bound to
   * `ord` + `planRev` (a run launched from a chat proposal REQUIRES `planRev` on every plan-gate answer). ABSENT on an
   * older daemon: today's flow; send no `accepts`, `planRev` or person proposals.
   */
  chatJobProposals?: boolean;
  /**
   * (crew#1697) The Memory page's soft retire and restore are served: `POST /memory/retire-item` retires (hides, keeps)
   * instead of erasing, `GET /memory?retired=1` lists the retired ones, `POST /memory/unretire` restores one and
   * `POST /memory/erase-item` deletes one for good. ABSENT on an older daemon: `retire-item` ERASES there and the
   * other three are not served.
   */
  memoryRestore?: boolean;
  /** (crew#1697) `POST /knowledge/forget` is served ({@link ForgetKnowledgeBody}). ABSENT on an older daemon. */
  knowledgeForget?: boolean;
  /**
   * (api-types 0.196.0) A job proposal's Start takes `power` ({@link ChatProposalDecisionBody.power}). ABSENT on an
   * older daemon: send no `power` (the strict body refuses it); a chat job then always stops at its first plan.
   */
  chatJobPower?: boolean;
  /**
   * (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §14) What a chat can do with artifacts, one flag per operation, each
   * true only once its slice ships. `context`: `ChatMessageBody.context` is accepted ({@link ChatMessageContext}),
   * `POST /chats {seedFromArtifact}` is served, and each turn's seats get the open artifact, the runs the person names
   * and the ids they may use, recorded per turn as a `context` transcript record. `proposals` (api-types 0.170.0,
   * slice A2): a seat's `wicked-make` block becomes a crew-resolved proposal card answered by a person. The operations
   * (`create`, `refine`, `theme`, `demo`) are later slices and are `false` until then (all `true` with `stub: true` in
   * the test configuration). ABSENT on an older daemon: read every flag as `false`, and send no `context` (the message
   * body is strict there, so the field would be refused).
   */
  chatArtifacts?: ChatArtifactsCapabilities;
  /**
   * (api-types 0.172.0, DES-APPS-001) PRESENT means the app store is served: `GET|POST /apps`, `GET /apps/:app`, and
   * the human-only edits, undo, redo and restore. The flags of {@link AppsCapabilities} are about the OTHER routes:
   * each says whether that route serves for real yet (rather than `501`). A skin shows Apps only when this is
   * present. ABSENT on an older daemon.
   */
  apps?: AppsCapabilities;
}

/** {@link HealthCapabilities.chatArtifacts} (api-types 0.169.0). */
export interface ChatArtifactsCapabilities {
  context: boolean;
  /** crew#1463: accepts studio's answer instructions in `ChatMessageContext.instructions` wherever context is on. */
  instructions: boolean;
  /**
   * (api-types 0.170.0, slice A2) A seat's `wicked-make` block becomes a crew-resolved proposal ({@link ArtifactProposal},
   * transcript kinds `proposal` / `proposal_accepting` / `proposal_decided`, `/ws` {@link ChatProposalFrame}) and
   * `POST /chats/:id/proposals/:pid` answers it. Seats are told only about the operations below that are `true`, and
   * the resolver and the accept route refuse the others, so with every operation `false` no card is made.
   */
  proposals: boolean;
  create: boolean;
  refine: boolean;
  theme: boolean;
  demo: boolean;
  /**
   * (api-types 0.170.0) The daemon runs the chat-artifacts TEST configuration (DES §13 A2): every operation resolves,
   * and Go on a proposal of a kind in {@link stubOps} records a stub dispatch and starts NOTHING (a skin says so on that
   * card). With `stubOps` absent (a daemon before 0.171.0), that is every kind. ABSENT in production.
   */
  stub?: true;
  /**
   * (api-types 0.171.0, slice A3) The operations whose Go records a stub dispatch and starts nothing under the TEST
   * configuration; every other advertised operation starts real work (A3: `create` is real, `refine`, `theme` and
   * `demo` stay stubs until their slices). ABSENT in production. A skin says "starts nothing" only for these kinds;
   * before this field, `stub: true` meant every kind.
   */
  stubOps?: ArtifactProposalKind[];
  /**
   * (api-types 0.200.0, crew 0.18.2) A seat may propose adding a git repository to a project (`onboard` proposals). A
   * client that draws those cards declares `accepts: ['onboard']` on the chat's open and each message; crew tells the
   * seat about them only then (else it points the person to Repositories → Add a repository). ABSENT on an older daemon.
   */
  onboard?: boolean;
  /**
   * (studio#1140) A demo video's cut may be sent as `ChatMessageContext.artifact` (`<mount>/<doc>` of the cut
   * document): crew reads it as a video the chat can't change. The seat is told so and pointed to the video editor's
   * own controls (Chapters, Captions, Theme), and a `refine` of it is blocked, at the card and at Go. ABSENT
   * on an older daemon, which would read a cut as a page a refine may change: a client does not send a cut as in view
   * there.
   */
  cutInView?: boolean;
  /**
   * (api-types 0.225.0, studio#1140 option (a), crew#1814) A seat may propose a change to the demo video open in the
   * chat (`cut` proposals): drop, move, rename or trim chapters and set a chapter's caption words. A client that draws
   * those cards declares `accepts: ['cut']` on the chat's open and each message; crew tells the seat about them only
   * then (else the seat says this chat can't change the video, as with {@link cutInView} alone). Go posts the card's
   * frozen ops to the video tool's recut once; the new version comes back as {@link ProposalResult.version}. ABSENT on
   * an older daemon.
   */
  cut?: boolean;
}

// ── A run's working document (program DES-POWER-MODE §8.3, §9; api-types 0.148.0) ──────────────────

/** The working document's sections, in order. */
export type WorkingDocSectionId = 'goal' | 'approach' | 'decisions' | 'constraints' | 'questions' | 'next';

/** Who wrote a version: a person (the operator), a plugin's own generated lines, the power orchestrator's own notes
 *  (`agent`, id `agent:<seat>`: Approach and Decisions only, never a steer), or crew (the first version). */
export type WorkingDocAuthor =
  | { kind: 'human'; id: string }
  | { kind: 'plugin'; id: string }
  | { kind: 'agent'; id: string }
  | { kind: 'system'; id: 'crew' };

/** One version of the working document, as crew attributed it. */
export interface WorkingDocTrailEntry {
  version: number;
  parent: number | null;
  author: WorkingDocAuthor;
  /** The plugin that hosted a person's edit (`plugin:<id>@<version>`), or null. */
  surface: string | null;
  sections: WorkingDocSectionId[];
  /** Unix millis. */
  at: number;
  /** The steering note this version made, or null (a plugin's lines and Decisions / Open questions never steer). */
  steerId: string | null;
}

/** One steering note a person's version became. It rides the next step's prompt (the operator inject); it never
 *  answers, skips or changes a gate, check, review or QE step. */
export interface WorkingDocSteer {
  id: string;
  version: number;
  sections: WorkingDocSectionId[];
  /** `next`: the next step, once. `standing`: Constraints and steering, re-sent before every later step until a
   *  later edit replaces it. With the engine's context block ({@link WorkingDocView.context}) only Next makes a steer:
   *  Goal, Approach and Constraints go in the block. */
  kind: 'next' | 'standing';
  /** Exactly what was sent. */
  note: string;
  at: number;
  by: string;
  /** When the engine took it (queued for the next step), or null. */
  queuedAt: number | null;
  /** The step whose prompt carried it. */
  pickedUp: { ord: number | null; step: string | null; at: number } | null;
  /** Why it was not sent (the job had ended, the engine refused), or null. */
  error: string | null;
  supersededBy?: string | null;
  renewals?: number;
  /** (0.161.0, DES-VOICE) The person said the edit and confirmed it on screen: the thread says "You (by voice)".
   *  ABSENT on a typed edit (and on an older daemon). It grants nothing. */
  input?: 'voice';
}

/** `GET /runs/:id/working-doc` (and the body of `POST /runs/:id/working-doc`). */
export interface WorkingDocView {
  runId: string;
  /** Null until the run has one. The document is a wicked-interactive document of kind `phase-report`. */
  doc: { projectId: string; docId: string; head: number } | null;
  sections: Record<WorkingDocSectionId, string> | null;
  labels: Record<WorkingDocSectionId, string>;
  trail: WorkingDocTrailEntry[];
  steers: WorkingDocSteer[];
  /** (0.151.0) `true` when crew itself writes the document's event-derived lines (Decisions answered, Open questions,
   *  Next) from the run's own log, as `plugin:wicked-phase-report@…`: a host plugin then writes none of its own and
   *  only renders and takes a person's edits. ABSENT on an older daemon — read as `false` (the plugin keeps writing). */
  eventLines?: boolean;
  /** (0.198.0, context-doc-switch) The engine's CONTEXT BLOCK: the person's own Goal, Approach and Constraints, which the
   *  engine hands every agent the run spawns (workers, judges, rule judges, QE, councils). ABSENT when the engine keeps
   *  no block and crew never set one (an older engine or daemon): edits steer through notes (`steers`). */
  context?: WorkingDocContext;
}

/** One seat the engine handed the block to (`runContextDelivered`). `recipient`: `unit` | `judge` | `triage` |
 *  `council` | `team_member` | `qe` | `team_review` | `send_back`. `cli` may be empty when the engine named none. */
export interface WorkingDocContextRecipient {
  recipient: string;
  cli: string;
  ord: number;
}

/** (0.198.0) What the document's view says about the engine's context block (studio shows it with the document). */
export interface WorkingDocContext {
  /** The linked engine keeps a block and crew feeds it (no standing note). */
  engine: boolean;
  /** The version of the block the engine holds (its `sections` are what every agent now gets; a block withdrawn after a
   *  refusal holds none), or null (none set yet). */
  version: number | null;
  /** The person's sections in the block in force (empty: none, or withdrawn after a refusal). */
  sections: WorkingDocSectionId[];
  /** Sections crew cut to the caps (1,500 characters a section, 4,000 in all); each ends saying where it was cut. */
  cut: WorkingDocSectionId[];
  /** Unix millis the block in force was accepted, or null. */
  at: number | null;
  /** The last version that did not reach the agents, and why (e.g. too long once framed; "…; trying again" when the
   *  engine did not answer and crew retries). `cleared`: a block that was in force was withdrawn, so no words the person
   *  replaced stay in force. Null once a later version is in force. */
  error: { version: number; reason: string; at: number; cleared: boolean } | null;
  /** The seats the engine handed `version` to, first seen first (at most 24). */
  seenBy: WorkingDocContextRecipient[];
}

/** `POST /runs/:id/working-doc/versions`. `author: 'operator'` only from a person; `author: 'plugin'` writes only the
 *  plugin's own lines, under `decisions`, `questions` and `next` (never `goal`, `approach` or `constraints`: 403). A
 *  plugin's write never steers, in any section (`steer` is null). 409 `{head}` when the document moved since `base`. */
export interface ProposeWorkingDocRequest {
  base: number;
  sections: Partial<Record<WorkingDocSectionId, string>>;
  author: 'operator' | 'plugin';
  plugin?: { id: string; version: string };
  /** (0.161.0, DES-VOICE) The person said this edit and confirmed it on screen. On `author: 'operator'` only (400
   *  otherwise); kept on the steer ({@link WorkingDocSteer.input}) and the `run.steered.doc` audit line. */
  input?: 'voice';
}

export interface ProposeWorkingDocResponse {
  /** Null when nothing changed. */
  version: number | null;
  unchanged: boolean;
  steer: WorkingDocSteer | null;
  view: WorkingDocView;
}

/** `/ws` frame: a run's working document changed (a version, a steer, a pickup). Re-read `GET /runs/:id/working-doc`. */
export interface WorkingDocChangedEvent {
  type: 'workingDocChanged';
  session: string;
  head: number | null;
}

// ── Power mode (program DES-POWER-MODE; api-types 0.149.0) ──────────────────────────────────────────
//
// One orchestrator seat session builds the whole change in many turns; rigor is sized at intake, re-scored at
// checkpoints from the actual diff, and applied once at hand-off. The ENGINE computes every rigor value: nothing on a
// request or a plugin can lower it. Field names are camelCase on every surface (session, route, frame, bus row).

/** The operator's word for the engine's floor band (core `review_scale` bands): light 0-19, standard 20-39,
 *  high 40-69, highest 70-100 (or destructive). */
export type Rigor = 'light' | 'standard' | 'high' | 'highest';

/** What re-scored the run. `intake` is the QE plan; `commit` / `turn` / `timer` / `pre_handoff` are checkpoints;
 *  `operator` / `plugin` / `doc_edit` are raises; `toggle` records a power switch flip. */
export type RigorTrigger =
  | 'intake' | 'commit' | 'turn' | 'timer' | 'pre_handoff'
  | 'operator' | 'plugin' | 'doc_edit' | 'toggle';

/** A level rigor can never go below, and who set it. */
export interface RigorFloor {
  rigor: Rigor;
  /** `policy` (the assurance contract / required phases), `compliance` (a steering rule), `qe_plan`, `operator`,
   *  `plugin`, `doc_edit`. */
  by: 'policy' | 'compliance' | 'qe_plan' | 'operator' | 'plugin' | 'doc_edit';
  why: string;
}

/** What hand-off will apply, as the current rigor sizes it. */
export interface HandoffRequirements {
  /** `targeted`: the floor runs the change's targeted tests; `full`: the repo's full suite. */
  tests: 'targeted' | 'full';
  /** Reviews on a seat distinct from the orchestrator (never the builder, nor its subagents). `design` is not a
   *  separate step: the `review` step ({@link HandoffStep}) also judges the orchestrator's approach and counts as the
   *  band's `design` phase (operator ruling 2026-10-29); it is listed so the card can say so. */
  reviews: Array<{ kind: 'distinct_seat' | 'design' | 'security'; why: string }>;
  qeAcceptance: { required: boolean; why: string };
  /** Named checks beyond the repo's floor (QE plan / plugin added), in order. */
  checks: string[];
}

/** The intake QE plan's rigor record (`wicked.run.intake.planned`). The band is the engine's intent score of the
 *  declared scope; the QE plan (garden qe-risk-assessor + qe-test-strategist) can only RAISE it. */
export interface RigorPlan {
  rigor: Rigor;
  /** The engine's 0-100 intent score and its band (`"20-39"`). */
  score: number;
  band: string;
  highRisk: boolean;
  /** Plain reasons for the band (the scorer's, then the QE plan's). */
  reasons: string[];
  handoff: HandoffRequirements;
  /** Phases that stay phased even in power mode (policy, a steering rule, or the QE plan), with why. */
  mandatoryPhases: Array<{ phase: string; why: string }>;
  /** Non-null when power mode is refused for this run (policy or the plan requires phased), in one line. */
  phasedRequired: string | null;
  /** The QE plan's time estimate for the build, minutes; null when it gave none. */
  estimateMinutes: number | null;
  /** The QE plan's risks and planned test scenarios (pass 1), plain lines. */
  risks: string[];
  scenarios: string[];
  /** What rigor can never go below. */
  floors: RigorFloor[];
  /** The seat that planned (the intake unit's seat), and when (unix millis). */
  plannedBy: string;
  at: number;
}

/** The signals one checkpoint read from the actual diff. */
export interface RigorSignals {
  files: number;
  lines: number;
  /** Graph dependents within the scorer's hops; null when the graph could not be read. */
  dependents: number | null;
  /** Products (top-level areas) the diff spans. */
  spread: number;
  newDependencies: number;
  /** Sensitive areas touched: critical-path markers and steering-rule areas, plain words. */
  sensitive: string[];
  struggle: {
    failedRuns: number;
    reverts: number;
    turns: number;
    elapsedMinutes: number;
    estimateMinutes: number | null;
    /** 0-100; at or over the struggle line pauses the session. */
    score: number;
  };
  /** Planned scenarios with no test yet, or new surfaces the plan did not cover. */
  planGaps: string[];
}

/** One rigor-history row (`wicked.run.rigor.rescored`), written EVERY time the run is re-scored, raised, lowered or
 *  toggled — also when nothing changed (`direction: 'same'`). */
export interface RigorChange {
  /** 1-based, per run. */
  seq: number;
  at: number;
  trigger: RigorTrigger;
  /** Rigor before and after. The `intake` row has `from === to` (the planned rigor). Null only on a `toggle` row
   *  written before intake planned anything. */
  from: Rigor | null;
  to: Rigor | null;
  direction: 'up' | 'down' | 'same';
  /** The intake score, the score now, and `actual - planned`. */
  planned: number;
  actual: number;
  delta: number;
  reasons: string[];
  signals: RigorSignals | null;
  /** `engine`, a person's actor id, or `plugin:<id>@<version>`. */
  by: string;
  /** What held rigor up when a lowering was capped (empty otherwise). */
  floors: RigorFloor[];
  /** The checkpoint ordinal (1-based) and the orchestrator turn, when a checkpoint wrote it. */
  checkpoint: number | null;
  turn: number | null;
  /** This checkpoint paused the session ("suddenly complex"); see {@link PowerPause}. */
  paused: boolean;
}

/** One flip of the power switch. */
export interface PowerToggle {
  at: number;
  on: boolean;
  by: string;
  reason: string | null;
  /** The phases that stay phased after an Off -> On flip (the plan mandates them). */
  stayPhased: string[];
}

/** The session is paused at a checkpoint: a two-band jump, a destructive marker, spread into another product, a new
 *  dependency in a sensitive area, or struggle past its line. The orchestrator waits at its turn end (the run stays
 *  `executing`; no engine gate opens under an in-flight unit) until `POST /runs/:id/power/pause`
 *  ({@link PowerPauseRequest}) answers. */
export interface PowerPause {
  at: number;
  checkpoint: number;
  reasons: string[];
  /** `split` is recommended when the diff spans two or more products. */
  recommended: 'split' | 'switch_phased' | 'continue_high' | 'stop';
}

/** One hand-off step as it ran. */
export interface HandoffStep {
  step: 'rescore' | 'checks' | 'review' | 'security' | 'qe' | 'compliance';
  /** The hand-off round this row belongs to (1-based): a failed round's rows stay, the next round adds its own. */
  round: number;
  ord: number | null;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  /** The seat that ran it (never the orchestrator for a review / QE). */
  seat: string | null;
  summary: string | null;
  at: number;
}

/** A run's power-mode state: `AgentSession.power`, and the body of `GET /runs/:id/power`. */
export interface PowerState {
  /** The switch, now. */
  on: boolean;
  /** False when policy or the plan requires phased; {@link refusedReason} says why. */
  available: boolean;
  refusedReason: string | null;
  /** Current rigor (null before intake has planned). */
  rigor: Rigor | null;
  plan: RigorPlan | null;
  history: RigorChange[];
  toggles: PowerToggle[];
  /** The orchestrator seat session: its seat, the build unit, turns so far, and whether it is in a turn now. */
  orchestrator: { cli: string | null; ord: number | null; turns: number; inTurn: boolean; sessionRestarts: number };
  /** Every orchestrator turn so far, oldest first (at most the last 50). */
  turnLog: PowerTurnRecord[];
  checkpoints: number;
  /** The hand-off as it runs: round 1 is the first hand-off; a failure goes back to the SAME session as a new turn
   *  and starts the next round. After `maxRounds` the run asks the operator. */
  handoff: { round: number; maxRounds: number; steps: HandoffStep[] } | null;
  pause: PowerPause | null;
  /** The insights row for planned vs actual (written when the run ends). */
  outcome: PowerOutcome | null;
  /** Floors set after launch (an operator's raise), kept whether or not intake planned anything; the intake plan's own
   *  are on `plan.floors`. Rigor never goes below any of them. */
  floors: RigorFloor[];
}

/** One orchestrator turn as recorded. */
export interface PowerTurnRecord {
  turn: number;
  attempt: number;
  cli: string;
  startedAt: number;
  endedAt: number | null;
  outcome: 'checkpoint' | 'handoff' | 'paused' | 'failed' | 'cap' | null;
  summary: string | null;
}

/** Planned vs actual, recorded when a power run ends (the insights calibration input). */
export interface PowerOutcome {
  plannedRigor: Rigor;
  finalRigor: Rigor;
  plannedScore: number;
  finalScore: number;
  estimateMinutes: number | null;
  actualMinutes: number;
  turns: number;
  checkpoints: number;
  handoffRounds: number;
  operatorGates: number;
  outcome: 'delivered' | 'completed' | 'failed' | 'cancelled';
}

/** `GET /runs/:id/power` (404 for an unknown run; a run launched phased answers `on: false`). */
export interface PowerView extends PowerState {
  runId: string;
}

/** `POST /runs/:id/power`: flip the switch; 200 answers {@link PowerView}. On -> Off is always allowed (adds rigor;
 *  the remaining work goes phased). Off -> On is allowed only for phases the plan does not mandate; a phased-required
 *  run answers 409 {@link PowerConflict}. Human actors only; audited `run.power_mode.toggled`. */
export interface PowerToggleRequest {
  on: boolean;
  reason?: string | null | undefined;
}

/** `POST /runs/:id/rigor`: raise rigor; 200 answers {@link PowerView}. Never lowers: a lower or equal `atLeast` is
 *  409 {@link PowerConflict}. The raise becomes a floor. Human actors only; audited `run.rigor.raised`. */
export interface RigorRaiseRequest {
  atLeast: Rigor;
  reason: string;
}

/** `POST /runs/:id/power/pause`: answer a checkpoint pause ({@link PowerPause}); 200 answers {@link PowerPauseAnswer}.
 *  `continue_high` raises rigor to at least high (an operator floor), `continue` goes on (the `note`, if any, is the
 *  next turn's steer), `switch_phased` flips the switch off (the build hands off as it stands), `stop` cancels the
 *  run. 409 {@link PowerConflict} when the run is not paused. Human actors only; audited `run.power_mode.paused`. */
export interface PowerPauseRequest {
  decision: 'continue_high' | 'continue' | 'switch_phased' | 'stop';
  note?: string | null | undefined;
  /** (crew#1739) The pause this answers, as the card showed it ({@link PowerPause.checkpoint}). When either this or
   *  {@link at} is given and the open pause differs (or none is open), the answer is refused with 409
   *  {@link PowerPauseChanged} and nothing changes. Omit both to answer whatever pause is open. */
  checkpoint?: number | undefined;
  /** (crew#1739) The pause this answers: its {@link PowerPause.at}. */
  at?: number | undefined;
}

/** (crew#1739) A power pause's identity: its checkpoint and when it opened. */
export interface PowerPauseIdentity {
  checkpoint: number;
  at: number;
}

/** (crew#1739) The 200 body of `POST /runs/:id/power/pause`: the run's power view after the answer, and the pause the
 *  answer consumed (null when the daemon read none open just before answering). */
export interface PowerPauseAnswer extends PowerView {
  answered: PowerPauseIdentity | null;
}

/** (crew#1739) The 409 body when a pause answer names a pause that is no longer open. `open` is the pause open now,
 *  or null when the run is not paused. */
export interface PowerPauseChanged extends PowerConflict {
  open: PowerPauseIdentity | null;
}

/** The 409 (and 422) body of the power routes. */
export interface PowerConflict {
  error: string;
  reason: string;
}

/** `/ws` frame: intake planned the run's rigor (bus `wicked.run.intake.planned`). */
export type PowerIntakePlannedEvent = {
  type: 'powerIntakePlanned';
  session: string;
  ord: number;
  plan: RigorPlan;
};

/** `/ws` frame: the run was re-scored, raised, lowered or toggled (bus `wicked.run.rigor.rescored`). */
export type RigorRescoredEvent = {
  type: 'rigorRescored';
  session: string;
  change: RigorChange;
};

/** `/ws` frame: a checkpoint ran (bus `wicked.run.checkpoint.reached`). `picked` = the operator messages and doc
 *  steers the next turn's prompt carries. */
export type PowerCheckpointEvent = {
  type: 'powerCheckpointReached';
  session: string;
  ord: number;
  checkpoint: number;
  turn: number;
  trigger: 'commit' | 'turn' | 'timer' | 'pre_handoff';
  /** The worktree HEAD at the checkpoint (short sha), null before the first commit. */
  head: string | null;
  picked: number;
  rigor: Rigor;
  paused: boolean;
  /** The pause this checkpoint opened (also on `PowerState.pause`), else null. */
  pause: PowerPause | null;
  at: number;
};

/** `/ws` frame: an orchestrator turn started (bus `wicked.run.turn.started`). */
export type PowerTurnStartedEvent = {
  type: 'powerTurnStarted';
  session: string;
  ord: number;
  attempt: number;
  turn: number;
  cli: string;
};

/** `/ws` frame: an orchestrator turn ended (bus `wicked.run.turn.completed`). `outcome`: `checkpoint` (more turns
 *  follow), `handoff` (the orchestrator declared hand-off), `paused`, `failed`, `cap` (the turn cap; handed off). */
export type PowerTurnCompletedEvent = {
  type: 'powerTurnCompleted';
  session: string;
  ord: number;
  attempt: number;
  turn: number;
  cli: string;
  outcome: 'checkpoint' | 'handoff' | 'paused' | 'failed' | 'cap';
  /** The orchestrator's one-line summary, or null. */
  summary: string | null;
};

export type PowerTurnEvent = PowerTurnStartedEvent | PowerTurnCompletedEvent;

/** `/ws` frame: a hand-off step changed (bus `wicked.run.handoff.stepped`). */
export type PowerHandoffEvent = {
  type: 'powerHandoffStepped';
  session: string;
  round: number;
  maxRounds: number;
  step: HandoffStep;
};

/** `/ws` frame: the power switch flipped (bus `wicked.run.power.toggled`). */
export type PowerToggledEvent = {
  type: 'powerToggled';
  session: string;
  toggle: PowerToggle;
};

/** `/ws` frame: what the orchestrator did in the worktree, read off git by the engine (bus
 *  `wicked.run.activity.recorded`). Polled about once a minute during a turn and at its end, so rows arrive in
 *  batches, not keystroke by keystroke. `edit`: a file whose +/- against the run's base changed since the last look
 *  (`path`, `added`, `removed`: the file's totals against the base, not the delta). `commit`: a new commit (`sha`
 *  short, `subject`, `added`, `removed` of that commit). Test runs are NOT reported (the headless carrier records
 *  no exit codes); the hand-off's `checks` step and `repoChecksEvaluated` carry the test results. */
export type PowerActivityEvent = {
  type: 'powerActivity';
  session: string;
  ord: number;
  turn: number;
  at: number;
  kind: 'edit' | 'commit';
  path: string | null;
  added: number | null;
  removed: number | null;
  sha: string | null;
  subject: string | null;
};

/** `/ws` frame: a seat's tool call started or finished, live from its stream as it happens (bus
 *  `wicked.run.tool.started` / `wicked.run.tool.finished`). Sent for claude, codex (`exec --json` items) and pi
 *  (`--mode json` tool executions); at most 24 frames per 2 s and 4000 per attempt, and a call shown starting is
 *  always shown finishing. `target` is a repo-relative path, a search, or a command with secrets cut, at most 160
 *  characters. (0.151.0) `state: 'working'` (bus `wicked.run.tool.working`) is a quiet seat's heartbeat, any seat,
 *  copilot included: after 15 s with no frame, one per 15 s while it stays quiet, `id` `working-<attempt>` (update one
 *  row), `kind: 'working'`, `tool` the seat, `target` `last output N s ago`, `durationMs` that silence. */
export type ToolActivityEvent = {
  type: 'toolActivity';
  session: string;
  ord: number;
  attempt: number;
  at: number;
  id: string;
  state: 'started' | 'finished' | 'working';
  kind: 'read' | 'search' | 'run' | 'test' | 'edit' | 'write' | 'skill' | 'task' | 'other' | 'working';
  tool: string;
  target: string | null;
  ok: boolean | null;
  durationMs: number | null;
  /** The launch's seat key (core#1786); absent from cores before it, never null. */
  cli?: string;
};

/** `/ws` frame: new working notes from the power orchestrator's stream (bus `wicked.run.notes.recorded`): its
 *  approach when stated or restated, and each new decision with its reason. Crew writes them into the run's working
 *  document as `agent:<seat>`; they never steer. */
export type PowerWorkingNotesEvent = {
  type: 'powerWorkingNotes';
  session: string;
  ord: number;
  attempt: number;
  turn: number;
  seat: string;
  at: number;
  approach: string | null;
  decisions: Array<{ text: string; why: string | null }>;
};

export type PowerEvent =
  | ToolActivityEvent
  | PowerWorkingNotesEvent
  | PowerActivityEvent
  | PowerIntakePlannedEvent
  | RigorRescoredEvent
  | PowerCheckpointEvent
  | PowerTurnEvent
  | PowerHandoffEvent
  | PowerToggledEvent;

/** The engine's bus mirror of the power frames (and the first `wicked.run.*` lifecycle set, DES-PLUGIN-EVENTS §3.1),
 *  4-segment `wicked.<domain>.<noun>.<verb>`, `domain=wicked-core`. */
export type RunBusType =
  | 'wicked.run.intake.planned'
  | 'wicked.run.rigor.rescored'
  | 'wicked.run.checkpoint.reached'
  | 'wicked.run.turn.started'
  | 'wicked.run.turn.completed'
  | 'wicked.run.handoff.stepped'
  | 'wicked.run.power.toggled'
  | 'wicked.run.activity.recorded'
  | 'wicked.run.tool.started'
  | 'wicked.run.tool.finished'
  | 'wicked.run.tool.working'
  | 'wicked.run.notes.recorded'
  | 'wicked.run.unit.started'
  | 'wicked.run.unit.finished'
  | 'wicked.run.checks.evaluated'
  | 'wicked.run.human.awaited'
  | 'wicked.run.qe.decided'
  | 'wicked.run.steer.queued'
  | 'wicked.run.steer.delivered';

/** One mirrored row as a plugin feed or `GET /runs/:id/bus` serves it. `eventId` is the bus row id (ordered,
 *  at-least-once: dedupe on it). `seq` is the durable run log's `seq` of the event the row mirrors: a correlation and
 *  ordering value, strictly increasing within a run but WITH GAPS (the log counter is process-wide and most events
 *  are not mirrored) — never a continuity check. `payload` is the matching `/ws` frame without `type` and `session`
 *  (bulky `output` / `log` fields dropped), plus `runId`, `seq` and `at`. */
export interface RunBusRow {
  eventId: number;
  seq: number;
  type: RunBusType;
  runId: string;
  at: number;
  payload: Record<string, unknown>;
}

/** `GET /runs/:id/bus?after=<eventId>&limit=<n>`: the run's mirrored rows after a cursor, oldest first. `cursor` is
 *  the last row's `eventId` (pass it back as `after`); `rows` is empty and `cursor === after` when there are none.
 *  503 when the daemon has no bus. */
export interface RunBusPage {
  rows: RunBusRow[];
  cursor: number;
}

/** One `GET /health.warnings[]` entry (additive; wicked-core#411 / wicked-crew#497). */
export interface HealthWarning {
  /** `state-home.unregistered` today; open for later kinds (e.g. `seat.work_default`,
   *  api-types 0.133.0 — see `DiagnosticsSeatGovernance.roleFindings`). */
  kind: string;
  /** `info` (api-types 0.144.0, crew#1149): a notice, never a blocker — `skills.publishing` today. */
  severity: 'info' | 'warning' | 'error';
  message: string;
}

/** A run (`AgentSession`). */
export interface AgentSession {
  id: string;
  workflow_id: string;
  problem: string;
  /**
   * (api-types 0.149.0) The run's power-mode state ({@link PowerState}); ABSENT or `null` on a run launched phased
   * before power mode existed, or on an older engine. camelCase inside, unlike the session's own fields.
   */
  power?: PowerState | null | undefined;
  /**
   * A Power checkpoint needs a person's decision. Derived on `GET /runs` and `GET /runs/:id`,
   * with the same reason as `/system`; the run's status stays unchanged. ABSENT when no Power
   * checkpoint is paused, and on older daemons; never `null`.
   */
  person_needed?: { liveness: 'waiting_on_you'; reason: string };
  /**
   * (api-types 0.113.0; operator ruling 2026-10-12) The run's SHORT JOB TITLE, derived by the daemon
   * at DTO assembly on `GET /runs` and `GET /runs/:id` from {@link problem} — deterministic, at most
   * 60 characters (an ellipsis included), so every skin shows the same headline: the operator's words
   * without an attached studio context pack or step scaffold, cut at the first clause and then at an
   * aside ("— …", ", meaning …", " when …"), which reads as a clause end; only a cut at a word boundary
   * (no aside left) ends in "…". Onboarding runs read
   * "Set up <repo>"; a chat's ask run reads "A conversation about <repos>". The full text stays in
   * `problem` (show it on hover). ABSENT on a daemon before this field: a skin then falls back to its
   * own first-clause cut of `problem`, never an invented title.
   */
  title?: string;
  /**
   * (api-types 0.204.0, wicked-crew#1486) The run's priced spend, USD: the sum of every `cliUsage.costUsd` that carried a price (a
   * reported 0 is priced). `null` when usage was recorded but none of it was priced. Derived on `GET /runs/:id` ONLY;
   * ABSENT on `GET /runs`, on a run whose log has no usage frame, and when the log could not be read. A CLI that
   * reports tokens but no cost (codex) adds nothing here; see {@link usage_seats_unmetered}.
   */
  cost_usd?: number | null;
  /**
   * (api-types 0.204.0, wicked-crew#1486) The seats that reported usage without a price (a `cliUsage` frame with `costUsd` null, or a
   * `cliUsageUnreported` attempt), unique and sorted; `[]` when the run is fully priced. Same presence rules as
   * {@link cost_usd}. A non-empty list means {@link cost_usd} undercounts the run.
   */
  usage_seats_unmetered?: string[];
  entity_mode: EntityMode;
  collection_scope: string | null;
  clis: string[];
  status: SessionStatus;
  human_confirm: HumanConfirm;
  /**
   * Whether the run's deliver phase may push and open its PR WITHOUT a human confirming it
   * first (F-E2E-030; api-types 0.37.0, additive). `false` — the engine pauses before the `deliver` Tool unit
   * whatever `human_confirm` says; `true` — the launch opted out explicitly (`deliverGate:
   * 'auto'`). ABSENT on runs from an engine that predates the deliver gate (wicked-core-ts <
   * 0.7.24): such an engine delivers unattended — render no gate promise for it.
   */
  auto_deliver?: boolean;
  unit_ix: number;
  attempt: number;
  workdir: string | null;
  repo_ref: string | null;
  /** Launcher-declared extra write roots for the run's deliverables (wicked-core#259). */
  extra_write_roots: string[];
  /**
   * When the operator ARCHIVED this run (crew#265) — a write-off, not a delete: the run stays
   * fully readable but default run listings exclude it. Unix millis; `null` = live. Guard with
   * `== null` (the live API sends `null`, never omits the key).
   */
  archived_at: number | null;
  /** Optional operator note recorded at archival. */
  archive_note: string | null;
  /**
   * (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) The run's assurance contract, persisted
   * by the engine: `mode: 'reduced'` only when the launch opted in (`reducedAssurance: true`).
   * ABSENT on a run from an older engine (read it as unknown, never as `full`).
   */
  assurance?: RunAssurance;
  /**
   * (crew ≥ 0.9.0, EX-04) How the run's delivery was assured, when crew delivered it post-hoc
   * (`POST /runs/:id/deliver`): `verified: false`, with the tree before and after the lift — the
   * same label the PR body carries. Rehydrated from the `run.delivered` audit entry. ABSENT for an
   * in-run delivery (its receipt is `deliverLiftEvaluated.assurance`) and for an undelivered run.
   */
  delivery_assurance?: DeliveryAssurance;
  /**
   * (crew#720) The zip of the run's FINAL codebase, taken for every delivery whatever its outcome
   * (delivered, push refused, credentials missing, wrong account, lift conflict, a run that failed
   * after building, a cancel): `GET codebase_archive.url` downloads it. ABSENT when the run had no
   * repository, no archive has been taken yet, or the daemon predates the field.
   */
  codebase_archive?: CodebaseArchive;
  /**
   * (crew#720) Present when the run's deliver phase REFUSED for want of the provider credential
   * (`status: 'missing'`): the run waits at the deliver gate with its work kept, and `message` /
   * `missing` say what to set before approving the retry. ABSENT otherwise.
   */
  deliver_credentials?: DeliverCredentials;
  /**
   * The project this run is filed into (DES-UX-001 §8.2, CREW-UX-2; api-types 0.8.0) —
   * populated by the crew server from the membership record at DTO assembly on BOTH
   * `GET /runs` and `GET /runs/:id`, so clients no longer re-derive the run→project join.
   *
   * `null` = genuinely unfiled (the synthesized `default` project); ABSENT = a pre-0.8.0
   * server that never joins. Read with `== null` only if "unfiled" and "old server" may
   * collapse for your surface; a project chip should render only on `typeof === 'string'`.
   */
  project_id?: string | null;
  /**
   * Retry lineage (DES-UX-001 §8.3, CREW-UX-3; api-types 0.8.0): the id of the run this run
   * was launched as a retry of (`LaunchRunBody.retryOf`, validated at launch to name an
   * existing run). ABSENT — never `null` — when the run is not a retry: absence is the one
   * spelling of "no lineage", so `'retry_of' in session` and `!== undefined` agree.
   */
  retry_of?: string;
  /**
   * Durable operator guidance (DES-UX-002 §7.2 — spec'd there as CREW-UX-4, shipped as
   * CREW-UX-7; api-types 0.9.0): the ONE pre-gate note upserted via `PUT /runs/:id/guidance`,
   * populated at DTO assembly on both `GET /runs` and `GET /runs/:id`. ABSENT — never `null`
   * or `''` — when no note is set (never set, cleared, or a pre-0.9.0 server), so old clients
   * are unaffected and `'guidance' in session` and `!== undefined` agree.
   *
   * Operator-visible context ONLY: the governance gate never reads this field; the amend text
   * at gate decision (`GateDecision.amend`) remains the one injection point. Skins use it to
   * pre-populate the steer textarea when a gate arrives.
   */
  guidance?: string;
  /**
   * The run's delivery state (crew#393; api-types 0.18.0) — derived at DTO assembly on BOTH
   * `GET /runs` and `GET /runs/:id`, so a run whose reviewable work is sitting uncommitted in
   * its worktree can no longer look identical to one that delivered or had nothing to deliver:
   *
   *   - `'delivered'` — a PR was opened for this run (by the deliver phase, or post-hoc via
   *     `POST /runs/:id/deliver`); `deliverUrl` carries the PR URL.
   *   - `'pushed'`    — (api-types 0.69.0, N1) the run's branch was PUSHED and that is the whole
   *     delivery: no pull request could be opened because the origin is not a GitHub host gh can
   *     resolve (a local path, SSH, GitLab, ADO, Gitea…). `deliverBranch` + `deliverRemote` say
   *     what is where. Nothing is left to lift, so no post-hoc deliver is offered (`POST
   *     /runs/:id/deliver` answers 409); opening the pull/merge request is the forge's, by hand.
   *   - `'stranded'`  — reviewable work nobody lifted, reached two ways: a COMPLETED repo-scoped
   *     run with no recorded PR whose worktree still exists on disk AND carries work (derived
   *     honestly for OLD runs too — records written before this field existed strand the same
   *     way); OR (crew#418) a run whose deliver phase hit a LIFT collision — a rebase conflict
   *     (a push the remote REFUSED no longer strands: since 0.69.0 it parks the run at the
   *     engine's deliver-refusal gate, N4) — which the daemon reinterprets from the engine's
   *     `failed` to `completed`+`stranded`: its work is committed on the `wicked/<id>` branch (the engine
   *     reaps the now-clean worktree, but never the branch), recoverable via `POST /runs/:id/
   *     deliver`, which stands a throwaway worktree back up from that branch to lift it.
   *   - `'vacuous'`   — a COMPLETED repo-scoped run whose surviving worktree carries NO
   *     contribution at all (crew#311: nothing uncommitted, no run-branch commit — units all
   *     reached "done" while producing nothing). There is nothing to deliver; the recovery is a
   *     retry launch (`POST /runs {"retryOf":"<id>"}`). Never silently green: this is the loud
   *     spelling of the vacuous-completion class. Derived with the same two read-only git
   *     instruments the engine's own evidence floor uses; any probe failure keeps `'stranded'`
   *     (vacuity is only ever asserted on positive reads).
   *   - `'none'`     — everything else: repo-less runs, non-terminal runs, failed/cancelled
   *     runs, and completed runs whose worktree is gone.
   *
   * Always present on runs served by a 0.18.0+ daemon; absent only from an older server.
   *
   * ⚠ WIRE RESHAPE (0.17.0 → 0.18.0, NOT additive): 0.11.0–0.17.0 spelled this field as
   * `delivery?: { kind: 'pull_request'; url: string }`. The object form is GONE — the state
   * moved into this string and the URL into `deliverUrl`. A client reading `delivery?.url`
   * must move to `deliverUrl`.
   *
   * FAILURE of a deliver phase is not spelled here; it is `units[].status === 'rejected'`
   * plus `denial_reason` (crew#318's message), both already on the list wire.
   */
  delivery?: 'delivered' | 'pushed' | 'stranded' | 'vacuous' | 'none';
  /**
   * (crew#755; api-types 0.76.0) `'text_only'` on a COMPLETED free-text run (launched with neither a
   * workflow nor a plan) that had no repo and no write root of its own: whatever it did, it did in
   * text — nothing was changed, checked or delivered. Show it as such, never as plain completed
   * work. ABSENT on every other run (and on a daemon before the field).
   */
  outcome?: 'text_only';
  /**
   * (crew#762; api-types 0.79.0) Was delivery ASKED FOR on this run? A durable fact, so a skin can
   * tell a run kept locally as asked from one whose delivery was attempted and did not land, also
   * after a reload or a daemon restart. `stranded` with no deliver unit covers both.
   *   - `true`: the launch resolved `deliver: 'pr'`, OR a post-hoc `POST /runs/:id/deliver` was
   *     attempted (recorded before the script runs, whatever came of it), OR a delivery is on record.
   *   - `false`: the launch resolved `deliver: 'none'` and nothing was attempted since.
   *   - ABSENT: this daemon holds no launch record for the run and no attempt (a pre-field run, or a
   *     daemon before the field). Never fabricated.
   */
  deliver_requested?: boolean;
  /**
   * The delivered PR's URL (crew#393; api-types 0.18.0) — present exactly when
   * `delivery === 'delivered'`; absent otherwise (absence is the one spelling, never `null`).
   *
   * KNOWN LIMIT (inherited from 0.11.0): runs that delivered before a 0.11.0 daemon first saw
   * their terminal frame have no durable `run.delivered` audit entry — they read as
   * `'stranded'` while their worktree survives (post-hoc `POST /runs/:id/deliver` is
   * idempotent against the existing branch) and `'none'` after it is cleaned up.
   */
  deliverUrl?: string;
  /**
   * (crew#1667) The git author the run's deliver commit is made with: read once from the registered
   * repository when the job was set up (as git resolves it there, the same read wicked-core makes before
   * a seat commits), pinned on the deliver commit, and named on the deliver card ("Commits carry: …").
   * `null` = no git author could be resolved then (the card says so; git decides at commit time and
   * refuses without one). ABSENT when the run has no deliver step or its card predates the sentence.
   * A structured copy of the card's sentence, so a skin need not parse it (studio: api-types > 0.216.0).
   */
  deliverAuthor?: { name: string; email: string } | null;
  /** The pushed run branch (api-types 0.69.0, N1) — present exactly when `delivery === 'pushed'`. */
  deliverBranch?: string;
  /**
   * The remote the branch was pushed to (api-types 0.69.0, N1), with any URL userinfo removed —
   * present exactly when `delivery === 'pushed'`. May be a filesystem path (a local bare origin).
   */
  deliverRemote?: string;
  /**
   * The campaign this AD-HOC run was attached to at launch (`LaunchRunBody.campaignId`;
   * wicked-studio#27, api-types 0.19.0) — daemon-joined at DTO assembly on `GET /runs` and
   * `GET /runs/:id` from the launch record (audit trail), so it survives a daemon restart.
   * ABSENT — never `null` — when the run was not attached (absence is the one spelling).
   *
   * NOT set on a campaign's own DAG-node runs: those are correlated through
   * {@link Campaign.node_run_id} (their run ids are `{campaign}:{node}:a{attempt}`), and a
   * caller-chosen `sessionId` may legally contain `:`, so id-shape parsing is unsound — read
   * membership from the campaign, not from this field or the id.
   */
  campaign_id?: string;
  /**
   * The ad-hoc group label this run was launched under (`LaunchRunBody.groupLabel`;
   * wicked-studio#27, api-types 0.19.0) — daemon-joined like {@link AgentSession.campaign_id}.
   * ABSENT when the run is ungrouped. Runs sharing a label form one `RunGroup` on
   * `GET /campaigns`.
   */
  group_label?: string;
  /**
   * When this run was LAUNCHED — unix SECONDS (home command-center run metrics; api-types 0.24.0).
   * Daemon-derived at DTO assembly on BOTH `GET /runs` and `GET /runs/:id` from the `run.launched`
   * audit entry's timestamp (the daemon's durable system-of-record for run provenance — task #88),
   * joined exactly like {@link retry_of} / {@link guidance} and hydrated from the SAME trail scan
   * at boot, so it survives a daemon restart.
   *
   * This is the ONE launch instant the daemon records: "created" and "started" are the SAME event
   * here — the engine's `AgentSession` (wicked-core `domain.rs`) carries no launch time, so there
   * is no separate queued-vs-started split to expose. Unlocks time-bucketed KPI deltas and a real
   * 7/30/90-day range on the home dashboard.
   *
   * ABSENT — never `null`, never fabricated — when the daemon has no `run.launched` entry for the
   * run: a run launched OFF the `POST /runs` path (a repo's onboarding run, a campaign's own
   * DAG-node runs), a run predating this field, or a `--db`-isolated daemon reading a trail that
   * never saw the launch. Read with `typeof === 'number'`; a bucketed KPI or a 7/30/90-day range
   * must EXCLUDE an undated run, never date it with a fabricated now.
   *
   * COST: the list (`GET /runs`) deliberately carries NO cost — a per-run total means replaying the
   * durable event log per run on that hot path (the unbounded cost the GET /runs delivery-cache
   * architecture forbids). The detail route (`GET /runs/:id`) derives it: see {@link cost_usd} and
   * {@link usage_seats_unmetered}. A list-wide burn chart should sum `cliUsage.costUsd` from the live
   * `/ws` stream (or `GET /runs/:id/events`).
   */
  created_at?: number;
  /**
   * When this run reached a TERMINAL status — unix SECONDS (api-types 0.38.0; crew#496 / studio#230).
   * Mirrors {@link created_at}: daemon-derived at DTO assembly on BOTH `GET /runs` and
   * `GET /runs/:id` from a `run.ended` audit entry the daemon records when it sees the run's
   * terminal frame (`sessionCompleted` | `sessionFailed` | `runCancelled`), joined like
   * {@link retry_of} / {@link guidance} and hydrated from the same trail scan at boot. Together with
   * {@link created_at} ("started" ≡ "created" — the ONE launch instant) it gives a run its own clock;
   * a skin prefers these over the moment it happened to attach.
   *
   * A terminal run with no `run.ended` entry (it ended before this field existed, or while no
   * daemon was watching) is dated from the FIRST terminal frame in the engine's event log
   * (`GET /runs/:id/events`), derived at read time and never written back (crew#985).
   *
   * ABSENT — never `null`, never fabricated — when neither source has it: a run still live, or a
   * terminal run with no `run.ended` entry whose event log holds no terminal frame (it predates
   * the log). Read with `typeof === 'number'`; a duration
   * or a "finished N minutes ago" MUST be omitted for an undated run, never derived from now.
   * Distinct from {@link finished_at} (engine-side unix MILLIS, retention bookkeeping).
   */
  ended_at?: number;
  /**
   * The interactive DOCUMENT this run answered (wave 6, F-4R2-006 root fix; api-types 0.36.0) —
   * daemon-joined at DTO assembly on `GET /runs` and `GET /runs/:id` from the interactive seams'
   * handoff ledgers (the system of record for "this handoff was answered by this run"), so a skin
   * no longer parses `extra_write_roots` for it. `GET /runs?doc=<id>` filters on it. `null` =
   * genuinely not a document run; ABSENT = a pre-0.36 daemon. A document chip renders only on
   * `typeof === 'string'`.
   */
  document_id?: string | null;
  /**
   * Wave 6 (F-7R2-013): the run branch the worktree was minted on (`wicked/<run id>`, sanitized) —
   * recorded by the engine when the worktree is ready and durable past its reap, so
   * `GET /runs/:id/diff` serves the run's work from the branch (`source: 'branch'`) once the
   * worktree is gone. Absent for an unbound run and on an engine predating wave 6 (the daemon then
   * derives `wicked/<id>` itself).
   */
  run_branch?: string;
  /** Wave 6 (F-7R2-013): the commit the worktree was minted FROM (`runBaseResolved.baseCommit`) —
   *  the branch diff's base. Absent for an unbound run, a reused worktree, or an older engine (the
   *  daemon then uses the branch's merge-base with the default branch). */
  base_commit?: string;
  /** Wave 6 (F-7R2-013): when the run reached a TERMINAL status, unix millis. A COMPLETED run's
   *  worktree is RETAINED from here until archive or the engine's retention window elapses
   *  (`WICKED_COMPLETED_WORKTREE_KEEP_DAYS`, default 14). Absent on a live run and on older engines. */
  finished_at?: number;
  /** Wave 6 (F-7R2-006): the seats BENCHED for this run — never convened, never a failover or
   *  judge target. Absent (never `[]`) when none / on an older engine. */
  benched_seats?: BenchedSeat[];
  /**
   * The run's APPROVED INTENT AMENDMENTS, in the order a human decided them (wicked-core#555;
   * additive, engine ≥ the core-ts release after 0.7.30) — the `amend_intent` arm of a gate
   * ({@link GateDecision.action}). Each amendment is appended to every unit at or after the
   * gate's cursor, so the acceptance list each LATER EVALUATOR is handed changed with the
   * decision. Render them beside the run's original intent: this is what was withdrawn or
   * changed, and when. ABSENT (never `[]`) on an unamended run and on an older engine.
   */
  intent_amendments?: IntentAmendment[];
  /** crew#661: the declared skills this run's phases ran WITHOUT (the published skills snapshot did not
   *  hold them when the launching subsystem armed) — the run proceeded DEGRADED, and says so here.
   *  ABSENT (never `[]`) when the run launched fully armed, and on a daemon before this field. */
  skill_gaps?: RunSkillGap[];
  /**
   * The surface that triggered this launch (crew#632; crew ≥ 0.7.40): `'studio'` (web UI),
   * `'cli'` (wicked-crew CLI), or `'api'` (programmatic). ABSENT when the launch did not include
   * the field (an older daemon or a caller that omitted it).
   */
  channel?: 'studio' | 'cli' | 'api';
  /**
   * An opaque caller-supplied identifier for the user or system that triggered the launch
   * (crew#632; crew ≥ 0.7.40). ABSENT when the launch did not name one. Use `AgentSession.actor`
   * (the authenticated crew actor) for the identity of WHO launched; `launch_actor` is an
   * ADDITIONAL annotation the caller may attach (e.g. a CI job name or a studio tab id).
   */
  launch_actor?: string;
  /**
   * The number of warm seats in the chat this run was promoted from (crew#641/#642, item 5).
   * ABSENT — never `null` — when the run was not promoted from a chat (`chatId` absent at launch)
   * or on a daemon predating this field. A value of `1` means the intent was authored by a single
   * model that could not disagree with itself.
   */
  chat_seat_count?: number;
  /**
   * Whether the chat this run was promoted from was graph-grounded at launch (crew#641/#642,
   * item 5). `true` = at least one repo graph was bound and held entities; `false` = ungrounded.
   * ABSENT — never `null` — when the run was not promoted from a chat or on a daemon predating
   * this field.
   */
  chat_grounded?: boolean;
  /**
   * The chat this run was launched from (`LaunchRunBody.chatId`; C1, api-types 0.71.0) — on EVERY
   * run, terminal ones included, and after a daemon restart (read back from the `run.launched`
   * trail entry). ABSENT — never `null` — when the run was not launched from a chat, or on a daemon
   * before the field: check `GET /health.capabilities.runChatId` before grouping runs by chat.
   */
  chat_id?: string;
  /**
   * (api-types 0.171.0, DES-CHAT-ARTIFACTS-001 §4.3, slice A3) The chat proposal this run answers
   * (`<chatId>:<turnId>`, or a crew-made `<chatId>:retry:<runId>`), read back from the `run.launched`
   * entry after a restart. ABSENT on a run no proposal started.
   */
  proposal_id?: string;
  /** (api-types 0.171.0) The artifact a proposal-bound run makes (`<mount>/<doc>`, the mount a project id or `_unfiled`),
   *  so a skin finds an Unfiled run's document. ABSENT on a run no proposal started. */
  artifact_ref?: string;
  /**
   * (api-types 0.171.0, §6.2) A proposal-bound attempt ended without landing: the engine run failed or was stopped,
   * crew's landing check failed (no file, the document floor, the announce), or a daemon restart interrupted it
   * ("interrupted by a restart"). The chat and the document are released, and the chat holds a retry proposal
   * (`<chatId>:retry:<runId>`: Try again into the same document). ABSENT when the attempt landed or is still going.
   */
  landing_failed?: { reason: string; at: number };
  /**
   * (crew#552) The onboarding run this run was CHAINED from (a `capture-learnings` run the daemon
   * launched when that onboarding completed) — read back from the `run.launched` entry after a
   * restart. ABSENT on every other run. The live `/ws` frame is `runChained {session, from, workflow}`.
   */
  chained_from?: string;
  /**
   * (crew#854) `true` on a run an ASK launched (DES-ASK-TEAM-CHAT-001 §3: the chat's path), read back
   * from the `run.launched` trail entry after a restart. ABSENT — never `false` — on any other run
   * and on a daemon before the field.
   */
  ask_path?: true;
  /**
   * (crew#854) `true` while an ask path waits at its TURN gate: `awaiting_human` after an answer
   * step, with no creator step on the run. The next message in the chat is the answer (it continues
   * the path) — a skin draws no gate row and counts nothing as needing you. ABSENT otherwise: a
   * gate at a creator or research step, or after Continue in Build, is a real gate.
   */
  ask_turn?: true;
  /**
   * The engine's plan state (wicked-core `TeamPlanState`, DES-TEAMING-002 §8.4-§8.6; api-types
   * 0.46.0 types the engine field) — present on a run launched from a PLAN or a PRESET, ABSENT on
   * every other run (a registered def, the free-text planner) and on a team run before its launch
   * is scored. Engine-computed; typed here only as far as a skin reads it. Read the run's kind from
   * {@link AgentSession.run_identity}, which is resolved from this.
   */
  team_plan?: TeamPlanState;
  /**
   * What this run IS (seam X2; api-types 0.46.0) — daemon-resolved at DTO assembly on BOTH
   * `GET /runs` and `GET /runs/:id` from the engine's own record (the plan state above, else the
   * launch's recorded `sessionStarted`), never from the run's phase sequence. Always present on a
   * 0.46.0+ daemon; ABSENT from an older one. `system` replaces a skin's own list of system
   * workflow ids.
   */
  run_identity?: RunIdentity;
  /**
   * The run's EVIDENCE ROOT (WT-W1, DES-walkthrough-proof §4.2; api-types 0.74.0), minted by the
   * daemon for every repo-bound run on an engine that takes it: `<root>/author/<plan step>/` is
   * the walkthrough author's write dir, `<root>/<review step>/` the proof root only the jailed
   * `walkthrough_review` Tool writes. Read the walkthrough through `GET /runs/:id/walkthrough`, not
   * from this path. ABSENT on a repo-less run, on an engine before the field, and on older runs.
   */
  evidence_root?: string;
  /** (api-types 0.192.0) The shape the run was launched as, from its `run.launched` record; ABSENT when none was sent. */
  shape?: LaunchShape;
  /** (api-types 0.192.0) The chat proposal (pid) whose Go launched it: its plan-gate answers must carry `planRev`. */
  from_proposal?: string;
}

/**
 * The fields of the engine's `TeamPlanState` a skin reads (the engine sends more — every field is
 * engine-computed and additive).
 */
export interface TeamPlanState {
  /** The last plan rev assigned (accepted or held). `0` = none yet. */
  rev: number;
  /** The last ACCEPTED plan rev. `0` = no plan accepted yet. */
  accepted_rev: number;
  /** The preset the launch named. ABSENT on a user plan. */
  preset?: string;
  /**
   * (wicked-core#633, DES-TEAMING-002 X1; api-types 0.47.0) PRESENT while the run's PA is scoping
   * its launch plan — a creator plan or preset that declared no `touch` set. Until the `pa-scope`
   * unit's boundary decides the plan, the run's only unit is `pa-scope` (plan rev 1): what the run
   * will contain is not known yet. ABSENT once the plan is scoped (or when none needed scoping).
   */
  scope?: TeamPlanScopeHold;
}

/** The launch plan the PA is scoping (the engine's `ScopeHold`). */
export interface TeamPlanScopeHold {
  /** The launch plan as authored (the preset's steps or the user's plan), without `pa-scope`. */
  plan: { steps: TeamPlanStep[] } & Record<string, unknown>;
  /** The run has no repo: the PA rates the risk (`RISK`) instead of declaring a touch set. */
  unbound: boolean;
  /** The scope step's `SCOPE` / `RISK` lines once its turn folds; ABSENT until then. */
  answer?: { ord: number; attempt: number; by: string; lines: string };
}

/**
 * What a run is (seam X2; api-types 0.46.0), resolved by the daemon from the engine's record.
 *
 *   - `'preset'`    — launched from a preset; `name` is the preset.
 *   - `'user_plan'` — launched from a user-composed plan (the engine's per-run `<run>:plan-<rev>`
 *                     def); `name` is `null`.
 *   - `'workflow'`  — launched on a registered workflow def; `name` is its id (a crew-composed
 *                     per-run delivery/floor def reads as its base).
 *   - `'free_text'` — no workflow and no plan: the free-text planner; `name` is `null`.
 *   - `'unknown'`   — the daemon has no record of what the launch named (a run predating the
 *                     engine's event log, or an engine without the log read); `name` is `null`.
 */
export interface RunIdentity {
  kind: 'preset' | 'user_plan' | 'workflow' | 'free_text' | 'unknown';
  /** The preset or workflow name — `null` unless `kind` is `'preset'` or `'workflow'`. */
  name: string | null;
  /** `kind === 'user_plan'`, spelled out. */
  user_plan: boolean;
  /**
   * A machine-owned run (chat, onboarding, the interactive document and video seams, …): skins keep
   * it off delivery surfaces. Keyed by `name` against the daemon's ONE list — the same list that
   * stamps `WorkflowDef.is_system` on `GET /workflows`.
   */
  system: boolean;
}

/** An ordered unit of work within a run (`WorkUnit`). */
export interface WorkUnit {
  id: string;
  session_id: string;
  ord: number;
  description: string;
  stage: StageKind;
  assigned_cli: string | null;
  assigned_invocation: string | null;
  council_task_ref: string | null;
  routing: RoutingInfo | null;
  denial_reason: string | null;
  phase_ref: string | null;
  conformance_ref: string | null;
  phase_status: string | null;
  collection_scope: string | null;
  status: UnitStatus;
  skill_ref?: string | null;
  /** The command this unit runs directly (Tool-executor phases). `null`/absent for Agent units. */
  tool_cmd?: string[] | null;
  /** (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) The receipt of this unit's LAST gate,
   *  as `gateEvaluated.assurance` carried it. ABSENT until a gate ran, and on an older engine. */
  assurance?: AssuranceReceipt;
  /** (api-types 0.135.0) Every layer other than the repo-checks floor that denied this unit's last
   *  gate, plus any earlier denial over the same tree that gate did not ask again — the record
   *  `operator_judgment` reads (it is refused while any stands). `[]`: known, nothing but the floor
   *  denied. ABSENT (or `null`): unknown — a unit from before the record, or an older engine. The
   *  engine's own serialization, so its fields are snake_case (`claim_id`, `rule_ids`, …). */
  denials_behind?: Array<{ source: string; reason: string; [k: string]: unknown }> | null;
  /** Evaluator≠creator role. Present on def-driven units; absent on legacy/free-text. */
  role?: PhaseRole;
  /** Gate policy for this phase. Present on def-driven units; absent on legacy/free-text. */
  gate?: GateSpec | string;
  /** True when a pinned deterministic validator is attached to this unit. */
  has_validator_pin?: boolean;
  /**
   * True when this unit's backing phase declared `executes_code` (crew#311 / core#297 §2) —
   * carried from the def at plan time. The engine's code-evidence floor holds such a unit to a
   * worktree diff: a governed Creator unit with this flag cannot fold "done" over an untouched
   * worktree. Additive and skip-if-false on the wire: absent on non-code units, on units planned
   * before the field existed, and on an older engine.
   */
  executes_code?: boolean;
  /**
   * The BASE skill this unit follows (wicked-core#468; additive, skip-if-none on the wire): the
   * run's role-keyed discipline skill, copied onto every AGENT unit at plan time (never a Tool
   * unit). The unit header renders it with the unit's `role` as `discipline: <name> §<role> gen N`,
   * `N` from the unit's `skillsSnapshotHanded.gen` frame. Absent on runs without one, on units
   * planned before the field existed, and on an older engine.
   */
  base_skill_ref?: string | null;
  /**
   * The phase-catalog entry this unit instantiates (`build`, `review`, …) when it was planned from
   * a catalog-composed plan — a preset or a user plan (wicked-core `WorkUnit.catalog`,
   * DES-TEAMING-002 T3; api-types 0.46.0 types the engine field). ABSENT on every other unit.
   */
  catalog?: string;
  /** TRUE on a unit of a TEAM run (planned from the per-run plan def); ABSENT otherwise. Engine field. */
  team_run?: boolean;
  /**
   * TRUE when this unit's phase declared `requires_capture_report` (wicked-core#535 / BC-80) —
   * carried from the def at plan time. ABSENT on every other unit and on an older engine.
   */
  requires_capture_report?: boolean;
  /**
   * What the capture phase REPORTED, read from its output marker by the gate fold
   * (wicked-core#535 / BC-80): `derived` learnings, `submitted` proposals, `failed` submissions.
   * Present once a capture unit emitted a well-formed marker — whether it passed or denied, so the
   * counts are readable beside the denial. ABSENT on every other unit, on a capture unit whose
   * marker was MISSING (that denies; the denial is the record), and on an older engine.
   */
  capture_report?: CaptureReport;
  /**
   * TRUE when the worktree guard governs this unit (a def-driven, agent-executed
   * `executes_code: false` phase — a READ-ONLY phase; wicked-core `WorkUnit.worktree_guarded`,
   * derived at plan time). Skip-if-false on the wire: ABSENT on every other unit and on an older
   * engine. Typed here for crew#891 (the floor-fix gate is a read-only phase's).
   */
  worktree_guarded?: boolean;
  /**
   * TRUE when this unit runs the repository's own checks as its floor (wicked-core
   * `WorkUnit.repo_checks_floor`). Skip-if-false on the wire: ABSENT otherwise.
   */
  repo_checks_floor?: boolean;
  /**
   * The repo-checks evidence the fold attached to this unit (wicked-core `RepoChecksReport`),
   * typed only as far as a skin reads it (crew#891); the rest of the report rides the index
   * signature. ABSENT until the unit's gate folds, and when the floor does not apply.
   */
  repo_checks?: WorkUnitRepoChecks;
  /**
   * Every human gate note that amended this unit, oldest first (wicked-core#760
   * `WorkUnit.operator_rulings`) — the record the evaluator reviewing it reads. ABSENT when empty.
   */
  operator_rulings?: OperatorRuling[];
  /** (crew#894, wicked-core#810) The phase's worker pool (one creator plus monitors). ABSENT = 1. */
  pool?: number;
  /**
   * (api-types 0.124.0; crew#1058) Daemon-resolved: the seats a reassign of this unit is REFUSED
   * for — the authors of the work it checks (engine `authored_by` plus every earlier Build/Recon
   * agent unit's seat), served on a Review/Test agent unit of a run whose contract enforces a
   * distinct evaluator. `POST /runs/:id/reassign` answers 409 for such a target BEFORE it approves
   * the gate, so a skin offers none of them. ABSENT when no seat is refused, and on an older daemon.
   */
  reassign_refused?: string[];
  /**
   * (api-types 0.124.0) Engine field (`WorkUnit.authored_by`): every seat this unit was ever
   * dispatched on as its author, current seat aside (reassigned and failed-over creators). ABSENT
   * when empty, and on an older engine.
   */
  authored_by?: string[];
  /** (crew#894) How that pool was seated, once distributed (see {@link UnitPoolSeating}). ABSENT
   *  for a pool of 1 and before distribution. */
  pool_seating?: UnitPoolSeating;
  /**
   * (wicked-core#761) The FAIL items an operator landed this Evaluator unit over at its
   * `review_adjudication` gate, carried forward with the work. ABSENT when empty.
   */
  carried_items?: string[];
  /**
   * (wicked-core#686) The phase's AUTHORED instructions as a field: for the deliver phase, the gate
   * card the workflow wrote. {@link WorkUnit.description} still carries them after ` ||| ` (it is
   * the worker's prompt), but a reader takes them from here when
   * {@link WorkUnit.structured_description} is true. ABSENT when the phase has none, and on a
   * record that predates the field.
   */
  instructions?: string;
  /**
   * (wicked-core#686) Every approved intent amendment folded onto this unit, oldest first, as the
   * operator's text (the description also carries each one after the amendment prefix).
   * ABSENT when empty.
   */
  amendments?: string[];
  /**
   * (wicked-core#686) TRUE when the unit was planned with {@link WorkUnit.instructions} and
   * {@link WorkUnit.amendments} as fields: read them there and never split the description.
   * ABSENT (false) on a record that predates the fields; only then may a skin fall back to
   * re-parsing the description, as a legacy path.
   */
  structured_description?: boolean;
}

/**
 * How an operator's floor-only re-run ran (wicked-core `FloorRerunMode`, snake_case on the wire):
 * `extend` | `targeted` | `accept_partial` (wicked-core#469, the escalation arms of a floor that did
 * not finish) and `floor_fix` (crew#891, wicked-core#782 / #811 — a seat distinct from the
 * read-only phase made the operator's fix first; reached only through an approve with a note at
 * that phase's floor gate, never as its own `GateDecision.action`).
 */
export type FloorRerunMode = 'extend' | 'targeted' | 'accept_partial' | 'floor_fix';

/** (crew#891, wicked-core#782) The fix a `floor_fix` re-run makes before its floor runs. */
export interface FloorFix {
  /** The operator's note, verbatim — the fixing seat's whole task. */
  note: string;
  /** The seat that makes the fix: distinct from the read-only phase's own (evaluator ≠ fixer). */
  seat: string;
}

/** (wicked-core#469) A floor-only re-run the escalation gate armed on a unit, read by its next dispatch. */
export interface FloorRerun {
  mode: FloorRerunMode;
  /** `accept_partial`: the checks waived. Absent when empty. */
  waive?: string[];
  /** The seat's output from the attempt the gate reviewed (the fold reads it; the seat does not re-run).
   *  Always serialised (`""` when none). */
  output: string;
  /** `floor_fix` only (crew#891): the note and the distinct seat that makes it. */
  fix?: FloorFix;
}

/** {@link WorkUnit.repo_checks}: the parts of wicked-core's `RepoChecksReport` a skin reads. */
export interface WorkUnitRepoChecks {
  /** Whether the floor passed (vacuously true when nothing was detected). The engine always sends
   *  it; optional here because this type is a partial reading, and consumers (fixtures included)
   *  already hold units whose report they only partly know. */
  passed?: boolean;
  /** The operator's re-run this report answers; absent for the ordinary floor. */
  rerun?: FloorRerunMode;
  /** Checks the operator waived for this unit. Absent when empty. */
  waived?: string[];
  /** The re-run armed at the gate and not yet consumed. Absent otherwise. */
  requested_rerun?: FloorRerun;
  /** (api-types 0.205.0, wicked-core#1392) On a floor that did not finish: the source of the test
   *  command a `targeted` re-run would run (`.wicked/checks.json` `test_targeted`, or the derived
   *  set's source). Absent when there is none (the engine then refuses `targeted`) and on every
   *  other floor. */
  targeted_test?: string;
  [k: string]: unknown;
}

/**
 * One human gate note on a unit (wicked-core#760 `OperatorRuling`): `request_changes` | `amend`,
 * and `floor_fix` (crew#891, wicked-core#782) for an approve-with-note a distinct seat made as a
 * floor fix. Read an unknown token as a note, never as an error.
 */
export interface OperatorRuling {
  action: 'request_changes' | 'amend' | 'floor_fix' | (string & {});
  /** The operator's own words. */
  text: string;
  /** The amended unit's attempt when the ruling was given. */
  attempt: number;
  /** Unix millis. */
  at: number;
}

/**
 * (crew#894, wicked-core#810) A unit's worker-pool fill — `unitDistributed.pool` and
 * `WorkUnit.pool_seating` (the same keys; core-ts `UnitPoolSeatingJson`).
 */
export interface UnitPoolSeating {
  /** The phase's `pool` (after any plan step lowered it). */
  requested: number;
  /** Seats filled: the creator plus `monitors.length`. */
  seated: number;
  /** The monitor seat instances (`claude#2`), in the order the team supervisor summons them. */
  monitors: string[];
  /** Configured instances that could have filled the shortfall but are not signed in. */
  missing: string[];
  /** Why `seated < requested`; `null` when the pool was filled. */
  shortfall: string | null;
}

/** The counts a capture phase reported (`WorkUnit.capture_report`; wicked-core#535). */
export interface CaptureReport {
  derived: number;
  submitted: number;
  failed: number;
}

/** A run plus its ordered units (`SessionView`) — the shape `GET /runs` returns. */
export interface SessionView {
  session: AgentSession;
  units: WorkUnit[];
}

/**
 * The `code` of a 400 from `POST /api/v1/repos` when the repository could not be added (api-types 0.210.0): the
 * typed folder is not absolute (`repo_path_relative`), there is no folder at it (`repo_path_missing`), or the
 * daemon's clone was refused access with this computer's sign-in (`repo_clone_denied`; the `error` sentence
 * carries the clone's own words after it). Any other refusal carries no `code`.
 */
export type RegisterRepoRefusalCode = 'repo_path_missing' | 'repo_path_relative' | 'repo_clone_denied';

/** `POST /api/v1/maintenance` (api-types 0.220.0). Strict body; drain state lasts until restart. */
export interface MaintenanceRequest {
  drain: boolean;
}

/** `GET` and `POST /api/v1/maintenance` (api-types 0.220.0): admission and current work. */
export interface MaintenanceState {
  draining: boolean;
  /** Unix milliseconds when drain was enabled; `null` while admitting work. */
  since: number | null;
  /** No run is planning, distributing or executing. Parked and human-held runs are idle. */
  idle: boolean;
  active: Array<{ runId: string; status: string }>;
}

/** `DELETE /api/v1/repos/:id` success (api-types 0.220.0). Checkout and graph files stay on disk.
 *  Refusals: 404 `repo_not_found`; 409 `repo_in_use` (with `runIds` when crew's own check finds the
 *  live runs; an engine refusal names them in `error`) or `repo_in_project` (the projects named in
 *  `error`); 501 `repo_unregister_unsupported` on an older engine. */
export interface UnregisterRepoResponse {
  repoId: string;
  removed: true;
}

/** A registered git repository (`RepoEntry`). */
export interface RepoEntry {
  id: string;
  name: string;
  root_path: string;
  default_branch: string;
  registered_at: number;
  /** The repo's git remote. On `GET /repos`: the address the engine recorded, else the checkout's `origin`, credentials
   *  and query removed; absent when neither has one or it can't be shown safely. Other responses carry the engine's record. */
  git_url?: string;
  /**
   * ABSOLUTE path of this repo's code graph, resolved by the engine (wicked-core#170).
   *
   * Optional in the TYPE, mandatory in practice: an addon predating the field omits it, and
   * `codeGraphDb()` in the daemon's `repoPaths.ts` is where that turns into a loud error. Never
   * join this path yourself — six independent spellings is what FINDING-069 was.
   *
   * Since wicked-core#406 the path is `<daemon state home>/repo-graphs/<key>/estate.db` — never
   * inside `root_path`; a checkout's in-tree `.codegraph/` is reported in `findings`, not adopted.
   */
  code_graph_db?: string;
  /**
   * Diagnostics about the checkout the engine wants shown on the repo card (wicked-core#406) —
   * derived by the engine on every read like `code_graph_db`, never authoritative in the record.
   * An empty array for a clean checkout; optional in the TYPE only because an addon predating the
   * field omits it. Today's codes: `in_tree_code_graph_ignored` (the checkout carries a
   * `.codegraph/` an older engine indexed in-tree — ignored; `path` names the directory and
   * `message` says how to clear it) and `code_graph_root_unresolvable` (no repo-graph root
   * resolves for this daemon, so `code_graph_db` is empty).
   */
  findings?: RepoFinding[];
  /**
   * This repo's own seat base image (wicked-core#2023, core#1043 part 3; api-types 0.236.0): a local
   * image its seats are built on instead of the daemon's base. Absent when the repo has none. Set or
   * cleared with `PUT /api/v1/repos/:id/seat-base`. The engine never pulls it: a base the container
   * runtime lacks refuses the unit (`seat_base_missing`).
   */
  seat_base_image?: string;
  /**
   * The toolchain layers this repo's seats get (wicked-core core#1043 part 2; api-types 0.236.0),
   * derived by the engine on the reads a person sees (`GET /repos`, and the `PUT .../seat-base`
   * reply): one row per layer detected in the checkout, in catalog order. Absent from an engine
   * predating the field.
   */
  seat_layers?: RepoSeatLayer[];
}

/** One toolchain layer a repo's seats get (`RepoEntry.seat_layers[]`). */
export interface RepoSeatLayer {
  /** The layer id: `go`, `java`, `node`, `python` or `rust`. */
  id: string;
  /** Whether the layer is added to this repo's seat images. */
  enabled: boolean;
  /**
   * What turned it off, when it is off: `repo` (this repo's own switch), `daemon`
   * (`WICKED_SEAT_LAYERS=off`), `operator_base` (`WICKED_SEAT_BASE_IMAGE` is the toolchain) or
   * `repo_base` (this repo's own seat base image is the toolchain). `null` when it is on. A newer
   * engine may add values.
   */
  off_by: string | null;
}

/**
 * `PUT /api/v1/repos/:id/seat-base` body (api-types 0.236.0): set this repo's own seat base image,
 * or clear it with `null` or an empty string. 200 is the engine's updated `RepoEntry`. Refusals:
 * 400 `{error, details}` (body shape: `image` a string of at most 255 characters, or `null`), 400 `seat_base_invalid` (the engine's words: not a local image
 * name), 404 `repo_not_found`, 501 `repo_seat_base_unsupported` (an engine predating the setting).
 */
export interface SetRepoSeatBaseRequest {
  image: string | null;
}

/** One engine diagnostic on a registered repo (`RepoEntry.findings[]`; wicked-core#406). */
export interface RepoFinding {
  /** Stable machine code (`snake_case`) a consumer switches on. */
  code: string;
  /** Operator-facing explanation: what was found, why it is ignored, how to clear it. */
  message: string;
  /** The filesystem path the finding is about, or `null` when it has none. */
  path: string | null;
}

/** The run id of the onboarding run launched when a repo was registered (`GET /repos/:id/onboard`). */
export interface OnboardRef {
  runId: string | null;
}

/**
 * Runtime health of one council seat (crew#274).
 *
 * Derived by the daemon from the live CoreEvent stream — NEVER from config. The roster is
 * declarative: every configured CLI stays listed and enabled in `clis.toml`; quota/auth/runtime
 * errors are runtime state the platform detects and displays as `inactive` + the error excerpt.
 * Recovery is automatic: a captured-ok unit output for the seat, or an exit-0 `version_probe`
 * from the daemon's low-frequency recovery probe, flips the seat back to `active` and clears
 * the message — no operator hand-edit involved.
 */
export interface SeatHealth {
  /**
   * `inactive` is NO LONGER PRODUCED from crew 0.7.36 (api-types 0.38.0 doc; DES-L3 R5): the daemon
   * stopped flipping a seat on `stepFailed{workerError}`, on quota/401/timeout phrases and on
   * repeated ACP fallback — seat standing is the engine's per-run ballot bench
   * (`AgentSession.benched_seats`) plus the seat's own auth refusal (`RosterSeat.auth`). The token
   * stays in the union so a daemon before 0.7.36 still parses; a reader treats it exactly as
   * before (a seat-level error, recovery by the probe or a restart).
   */
  status: 'active' | 'inactive';
  /** Bounded excerpt of the last seat-level error; present while `inactive`. */
  message?: string;
  /** When the seat entered its current status (ISO-8601). */
  since: string;
  /** When the last seat-level error was observed (ISO-8601), if any was. */
  lastErrorAt?: string;
}

/**
 * A council seat (`AgenticCli`) as returned by `GET /roster`. Only the fields
 * the launch form uses are named; the index signature keeps the (large) rest of
 * the seat intact so it round-trips verbatim into `clisJson` on launch.
 */
export interface RosterSeat {
  /** (api-types 0.110.0, operator ruling 2026-10-11) An OPT-IN seat (opencode): never in a default
   *  launch roster — a launch surface shows it unticked with `optInNote` ("opt-in: known to stall")
   *  and includes it only when the operator ticks it. ABSENT for every other seat. */
  optIn?: true;
  optInNote?: string;
  key: string;
  display_name: string;
  binary: string;
  /** wicked-core#572: may cast a council ballot — and nothing more (see `work_eligible`). */
  enabled_for_council: boolean;
  /** (api-types 0.129.0) wicked-core#572: may be seated for work; absent means true. The engine's
   *  registry field, passed through verbatim. */
  seat_eligible_for_work?: boolean;
  category?: string;
  /**
   * Runtime health (crew#274). Additive: absent on a daemon predating the field, and safe to
   * round-trip into `clisJson` (the engine's `AgenticCli` deserializer ignores unknown fields).
   * Absent-or-default reads as `active` with no message.
   */
  health?: SeatHealth;
  /**
   * The shell invocation that runs this seat's own interactive login flow (seat sign-in;
   * wicked-core PR#278 `AgenticCli.login_invocation`). Passed through from the engine roster
   * VERBATIM — the daemon never synthesizes one. The operator runs it in their own terminal (the
   * Agents page copies it; `RosterSeat.issues[].commands` carries a `$HOME` display form). Absent on
   * an engine predating the field (serde omits `None`) and on seats with no known login flow.
   */
  login_invocation?: string;
  /** Container seats sign in through the daemon's disposable login terminal. */
  sign_in?: 'container';
  /**
   * Where a container seat's sign-in runs (with `sign_in: 'container'` only): `host` = this computer's
   * own CLI runs it (codex, pi, opencode), so a CLI missing here blocks the sign-in; `container` = a
   * login container runs it (claude, copilot), so nothing on this computer is needed.
   */
  sign_in_on?: 'host' | 'container';
  /**
   * The shell invocation that signs this seat OUT of its own configuration root (crew#615;
   * wicked-core#807 `AgenticCli.logout_invocation`, core-ts >= 0.7.43): the CLI's own documented
   * logout (`claude auth logout`, `codex logout`, `opencode auth logout`), prefixed with the seat's
   * root exactly like {@link login_invocation}. Passed through VERBATIM; absent for a seat whose CLI
   * documents no logout (copilot, pi, agy) and on an engine predating the field. `POST
   * /seats/:cli/logout` runs it.
   */
  logout_invocation?: string;
  /**
   * Whether the seat LOOKS signed in — a cheap file/env-presence HEURISTIC computed by the
   * daemon (`seat-signin.ts`), never a spawned probe and never proof the credential still
   * works. Three-valued on purpose: `true`/`false` when the seat's auth state is observable
   * from files or env, `null`/absent when it is unknowable cheaply (keychain-backed seats,
   * unknown seat keys, or a daemon predating the field).
   */
  signed_in?: boolean | null;
  /**
   * What `signed_in` MEANS for this seat (api-types 0.35.0, F-2R2-009): `signed_in` — a credential
   * artifact is observable; `signed_out` — none is and the seat needs one (a council benches it on
   * its first ballot; a chat refuses it up front); `not_required` — none is, but the seat answers
   * on a free tier with no account (`free_tier` names it); `unknown` — the probe cannot tell
   * cheaply (keychain-backed seats, unknown seat keys). Absent on a daemon predating the field.
   */
  auth?: SeatAuth;
  /**
   * Where `auth` came from (api-types 0.36.0, F-A45-006): `seat-stderr` — the seat ITSELF reported
   * no credential (a council ballot's "No API key found", a worker's 401, an authentication ACP
   * fallback) within the last 30 minutes with no ok output since, which OVERRIDES the credential-
   * file probe (`signed_in`) — the fresh rig's pi read `signed_in: true` off an empty `auth.json`
   * while every ballot failed. Absent = the probe decided (and since 0.36.0 the probe itself needs
   * a credential-SHAPED file, never mere presence).
   */
  auth_source?: 'seat-stderr' | 'probe';
  /** Present with `auth_source: 'seat-stderr'`, and with `probe` when it read signed out: the
   *  seat's own words, bounded. From api-types 0.115.0 (A8) account identifiers are dropped before
   *  they reach the wire: a JSON status keeps only `loggedIn` / `authMethod` / `apiProvider`, and
   *  email-, id- and key-shaped strings are masked. */
  auth_evidence?: string;
  /**
   * Present with `auth_source: 'probe'` (crew#630): ISO-8601 of the seat's own auth-status check
   * (`claude auth status`, `codex login status`) under the seat's configuration home, which then
   * decided `auth` and `signed_in` over the credential file. The daemon re-checks in the
   * background (a signed-in answer after 5 minutes, any other after 30 s). A probed seat whose
   * check has not answered yet reads `unknown`, never `signed_in` off its file.
   */
  probed_at?: string;
  /**
   * How far `auth` was VERIFIED (crew#645): `live` — the seat answered an authenticated request, or
   * refused one for want of a credential (a status command reads the stored login, so an expired
   * OAuth login still reads signed in there; the daemon makes one short live request when it says
   * signed in); `status` — only the status command answered (the live request could not tell);
   * `unverified` — nothing asked the seat (it has no status command, or its check has not answered
   * or could not tell). Optional on the wire: a daemon before it sends none.
   */
  login_check?: 'live' | 'status' | 'unverified';
  /** Present unless `login_check` is `live`: why, in the operator's words ("login unverified — …").
   *  Scrubbed like `auth_evidence` (A8). */
  login_note?: string;
  /** Present when `auth` is `not_required`: the free tier the seat answers on. */
  free_tier?: string;
  /**
   * Where the `not_required` reading came from: `registry` when the CLI's own record declared the
   * credential requirement, `crew-heuristic` when the daemon's per-CLI table did (today's only
   * source — the engine's `AgenticCli` declares none; a wicked-core follow-up). A reader can show
   * the heuristic as such.
   */
  free_tier_source?: 'registry' | 'crew-heuristic';
  /**
   * Whether a council would seat AND keep this seat as far as the daemon can tell: enabled for
   * council, runtime `health` active, `auth` not `signed_out`. The daemon's PREDICTION from its
   * own records — the engine still convenes whatever roster it is handed and benches a seat only
   * after it fails. Chat admission (`POST /chats` defaults) reads the same auth predicate.
   */
  council_eligible?: boolean;
  /** Present when `council_eligible` is false: the one reason, in the operator's words. */
  council_ineligible_reason?: string;
  /**
   * (api-types 0.129.0, crew#916, wicked-core#572) Whether the seat may be seated for WORK as far as
   * the daemon can tell: `seat_eligible_for_work` not false, `auth` not `signed_out`, no active
   * engine bench, login check answered. Independent of `council_eligible` — `enabled_for_council`
   * covers the ballot only, so a work-only seat reads `council_eligible: false, work_eligible: true`
   * and a reviewer-only seat the reverse. Neither false alone benches the seat: a launch benches it
   * only when both are false. Never handed to the engine (`clisJson` strips it). ABSENT on a daemon
   * before 0.129.0.
   */
  work_eligible?: boolean;
  /** (api-types 0.129.0) Present when `work_eligible` is false: the one reason, in the operator's words. */
  work_ineligible_reason?: string;
  /**
   * Present when THIS daemon's recent councils benched the seat: the engine's own
   * `councilSeatFailed` evidence (`non_zero_exit` / `timed_out`, the derivative `benched` kind
   * excluded), folded over a bounded window (`window_ms`) and cleared by the seat's next ok unit
   * output. `council_eligible` is false while it is present.
   *
   * @deprecated ABSENT from crew 0.7.36 (DES-L3 R5b): the daemon-wide council-failure ledger is
   * retired — the engine benches a dead seat per run at its own ballot threshold and the run DTO
   * carries the bench (`AgentSession.benched_seats`). Removed from this contract one minor later;
   * a reader must tolerate absence today.
   */
  council_bench?: RosterSeatCouncilBench;
  /**
   * (core#581) Present on a seat whose ACP config pins `verified_version`, once the daemon's
   * probe has answered: the build the seat's input-governance admission was proven against and
   * what the binary reports now. `matched: false` with `governanceClaimed: true` means the engine
   * fails the seat's ACP governance closed at every spawn.
   */
  version_pin?: SeatVersionPin;
  /**
   * (IG1-core-3, wicked-core-ts 0.7.41) The engine's governance class for the seat, derived from
   * its record — passed through verbatim. `null`/absent on an engine before the field.
   */
  governance_class?: EngineGovernanceClass | null;
  /**
   * (api-types 0.97.0, IG1-crew-1) The governance mode the seat runs under per scope kind (the
   * keys of `chat_admission`): what fences its tool calls. A crew reading — never handed to the
   * engine (`clisJson` strips it).
   */
  governance_mode?: Record<GovernanceScopeKind, SeatGovernanceMode>;
  /**
   * (api-types 0.115.0, DES-seats-page A1) The seat's installed version, for EVERY seat (not only
   * the pinned ones `version_pin` covers), read from its registry `version_probe` in the background.
   * ABSENT until the first reading, and for a pinned seat until its pin has been probed too.
   */
  version?: SeatVersion;
  /**
   * (api-types 0.115.0, A2) The account KIND the seat is signed in with — never an email, an account
   * or an organisation id. Present when `auth` is `signed_in` (`unknown` when the seat's status
   * command states no kind) or `not_required` (`free`).
   */
  account?: SeatAccount;
  /**
   * (api-types 0.115.0, A3) The engine's bench of the seat that is ACTIVE now: a run benched it on
   * its worker's or judge's own refusal, and crew keeps it out of new launches until `lifts_at`,
   * its next good turn, or — for an account bench (`not_logged_in`, `quota_exhausted`,
   * `usage_limit`) — a live sign-in check that answered after it. The week's history stays in
   * `GET /roster/record`. ABSENT when there is no active bench.
   */
  recent_bench?: SeatRecentBench;
  /**
   * (unreleased, PRODUCT-WORKS J4) The active bench, flat, for the Nerve Center
   * (`SystemCli.benchedUntil` / `stateReason`): ISO-8601 of when it lifts (`recent_bench.lifts_at`)
   * and why, in the operator's words. Both present iff `recent_bench` is.
   */
  benchedUntil?: string;
  benchReason?: string;
  /**
   * (unreleased, wicked-core#976) The engine's HOST-FLOOR bench reason for this seat: on the interim
   * host floor (`WICKED_SEAT_FLOOR` other than `container`) the engine refuses governed work on any
   * seat that keeps no per-call check there (anything but claude and a bounded codex), in every run.
   * The seat still reviews, triages and votes (those calls are ungoverned), so `council_eligible`
   * does not read it; `chat_admission` and `work_admission` (`host_floor_bench`) do. ABSENT when the
   * engine does not bench the seat, or its addon cannot say.
   */
  host_floor_bench?: string;
  /**
   * (unreleased, wicked-core#976) Present on the host floor when crew could not read the engine's
   * host-floor bench and holds no earlier reading: the operator's sentence. Admission then fails
   * closed — `chat_admission` refuses the seat (source `engine`, unless signed out), and
   * `work_admission` / `qe_reviewer` are ABSENT (not known).
   */
  host_floor_unknown?: string;
  /**
   * (api-types 0.115.0, A5) Whether a job of each scope kind would give the seat work, including
   * the engine's launcher benches (core#769's codex worktree bench, via `Core.worktreeBenched`).
   * ABSENT on a daemon whose engine addon cannot answer the worktree bench (wicked-core-ts without
   * `worktreeBenched`): crew does not restate the engine's rule.
   */
  work_admission?: Record<GovernanceScopeKind, SeatWorkAdmission>;
  /**
   * (api-types 0.115.0, A4) Whether the seat can run the isolated QE review. Since wicked-core#917
   * (core-ts 0.9.9) the engine starts the reviewer as a fresh session on any run seat it admits, so
   * a seat is eligible when it is signed in, a run bound to one repository keeps it (QE runs only
   * there), and the host's skill routing admits it to the QE skill (`Core.qeReviewerAdmitted`, wicked-core#923: a
   * Claude-only skills root admits claude seats only). A reviewer-only seat counts. ABSENT unless
   * the engine answers both `Core.worktreeBenched` (wicked-core#920) and `Core.qeReviewerAdmitted` (wicked-core#923).
   */
  qe_reviewer?: SeatQeReviewer;
  /**
   * (api-types 0.115.0, A6) What the Agents page shows for the seat, most important first (problem
   * before warning before note; within one, safety before availability). Crew sends codes and
   * facts; the client owns the words per code and shows `message` only for a code it does not know.
   */
  issues?: SeatIssue[];
  [k: string]: unknown;
}

/** Why a pinned seat reads `unproven` (api-types 0.131.0, crew#1004): `no_answer` — the pin's own
 *  `--version` check got no answer, so nothing confirms the build (it was not shown to differ);
 *  `different_build` — the check answered naming a build other than the pinned one (`observed`);
 *  `invalid_answer` — the check answered, but in a shape it cannot confirm (its first line is not
 *  the pinned build byte for byte) and without naming another build. A build is named by its id
 *  alone, pre-release and build suffixes included (`1.18.31`, `1.17.18-rc.1`), only as a whole
 *  token (`1.18.31.4` names none), never by the presentation around it: `opencode (1.17.18)`, a
 *  colour-coded `1.17.18` and `v1.17.18,` name only the pinned build; `1.17.18-beta` names another. */
export type SeatVersionUnprovenWhy = 'no_answer' | 'different_build' | 'invalid_answer';

/**
 * `RosterSeat.version` (api-types 0.115.0; `why` and `observed` 0.131.0). `status`: `proven` — the
 * pin's check answered with the pinned build; `unproven` — it did not, and governance fails closed,
 * with `why` saying which case and, on `different_build`, `observed` naming the build the check
 * saw; `no_pin` — the seat pins no build.
 *
 * `status` comes from the pin's check alone (it mirrors the engine's spawn-time check), never from
 * `installed`. The two are separate snapshots: the seat's own `--version` reading (`installed`,
 * `checked_at`) and the pin's check are cached apart, each with its own TTL, so for up to one TTL
 * after an upgrade `installed` may still read the pinned build while `why` is already
 * `different_build`. The build the check saw is `observed`, never `installed`; `installed` equal to
 * `proven` says nothing about the pin holding (crew#1004).
 */
export type SeatVersion = {
  /** The first non-empty line of the seat's `--version`, home written `~`; `null` when it did not answer. */
  installed: string | null;
  /** ISO-8601 of the `installed` reading. */
  checked_at: string;
  /** How the binary on PATH was installed, from its resolved path: under `node_modules` = `npm`, a
   *  Homebrew prefix = `brew`, else `other`; `null` when it is not on PATH. */
  install_source: 'npm' | 'brew' | 'other' | null;
} & (
  // `proven`: the build the seat's governance was proven on (`acp.verified_version`), `null` only
  // when it pins none. `observed`: the build the pin's check saw, on `different_build` only.
  | { status: 'no_pin'; proven: null }
  | { status: 'proven'; proven: string }
  | { status: 'unproven'; proven: string; why: 'no_answer' | 'invalid_answer' }
  | { status: 'unproven'; proven: string; why: 'different_build'; observed: string }
);

/** `RosterSeat.account` (api-types 0.115.0). */
export interface SeatAccount {
  kind: 'subscription' | 'api_key' | 'free' | 'unknown';
  /** A provider-public plan name (`Max`, `Pro`, `Team`, `Enterprise`), only from a fixed table. */
  plan?: string;
}

/** `RosterSeat.recent_bench` (api-types 0.115.0). */
export interface SeatRecentBench {
  /** The engine's cause token: `quota_exhausted`, `not_logged_in`, `not_installed`,
   *  `approval_unavailable`, `timed_out`, … */
  kind: string;
  /** Runs that benched the seat while this bench was active (at least 1). */
  runs: number;
  /** ISO-8601 of the latest bench. */
  last_at: string;
  /** ISO-8601 of when crew stops carrying it to new launches. (unreleased, PRODUCT-WORKS J4) For a
   *  quota bench (`quota_exhausted`, `usage_limit`): the engine's lift time (the provider's reset time
   *  when the refusal stated one, else the engine's backoff), or crew's backoff of 15, 30, then 60
   *  minutes by `strikes`; any other kind keeps crew's 30-minute window. */
  lifts_at: string;
  /** (unreleased, J4) Where `lifts_at` came from: the engine's `seatBenched.benchedUntilMs`, crew's
   *  quota backoff, or the fixed window. */
  until_source: 'engine' | 'backoff' | 'window';
  /** (unreleased, J4) Quota benches in a row with no good turn between (the backoff step); 0 on a
   *  non-quota bench. */
  strikes: number;
  /** Who benched it in the run: `worker`, `judge`, or (unreleased, J4) `reprobe` — its quota bench
   *  fell due and it did not answer the engine's re-probe. */
  source: string;
  /** The engine's own reason, verbatim (technical details). */
  reason: string;
}

/** Why a seat would get no work, one code per refusal (api-types 0.115.0; `host_floor_bench`
 *  unreleased, wicked-core#976: the engine refuses the seat's governed work on the host floor). */
export type SeatWorkReasonCode =
  | 'signed_out'
  /** (api-types 0.213.0) crew#1097: on the container floor this seat's image is missing and cannot be built (the reason names the remedy). */
  | 'seat_image_unavailable'
  | 'not_enabled'
  | 'reviewer_only'
  | 'recent_bench'
  | 'login_pending'
  | 'worktree_bench'
  | 'host_floor_bench'
  | 'scope_ungoverned';

/** `RosterSeat.work_admission[scope]` (api-types 0.115.0). `source`: `auth` — signed out;
 *  `launcher` — a launch benches it (disabled, reviewer-only, a recent bench, a pending login
 *  check, the engine's worktree bench or host-floor bench); `scope` — the scope's governance rule refuses it. */
export type SeatWorkAdmission =
  | { ok: true }
  | { ok: false; reason_code: SeatWorkReasonCode; source: 'auth' | 'launcher' | 'scope'; reason: string };

/** `RosterSeat.qe_reviewer` (api-types 0.115.0). */
export type SeatQeReviewer =
  | { ok: true }
  | {
      ok: false;
      /** `skill_not_admitted`: this host's skills root admits only a claude seat to the QE skill. */
      reason_code: Exclude<SeatWorkReasonCode, 'reviewer_only' | 'scope_ungoverned'> | 'skill_not_admitted';
      reason: string;
    };

/**
 * One `RosterSeat.issues` entry (api-types 0.115.0). Today's codes: `signed_out`, `qe_blocked`
 * (problems); `quota`, `usage_limit`, `benched`, `codex_worktree`, `host_floor` and `host_floor_unknown`
 * (unreleased, wicked-core#976), `version_unproven` (`params.why`: `no_answer` | `different_build` | `invalid_answer`,
 * api-types 0.131.0 — the same as `RosterSeat.version.why`; `params.observed`, on `different_build`
 * only: the build the pin's check saw, the same as `RosterSeat.version.observed`; `params.proven`;
 * `params.installed` when the seat's own `--version` answered),
 * `unchecked` (`params.why`: `no_governance` | `no_host_boundary`), `fence_scoped`,
 * `live_check_failed` (warnings); `opt_in`, `no_qe`, `unverified` (notes). A client must tolerate
 * an unknown code.
 */
export interface SeatIssue {
  code: string;
  severity: 'problem' | 'warning' | 'note';
  /** Names, versions, counts and ISO times only — never a CLI's free text. */
  params: Record<string, string | number>;
  /** Crew's one line, for a client that does not know the code. */
  message: string;
  commands?: SeatIssueCommand[];
}

/** A command an issue offers. Run the roster's `login_invocation` / `logout_invocation` (or
 *  `<binary> --version`); `display` is the safe rendering, the home directory written `$HOME`. */
export interface SeatIssueCommand {
  purpose: 'sign_in' | 'sign_out' | 'version';
  display: string;
}

/**
 * `GET /roster[?refresh=<key>]` (api-types 0.115.0 names it). With `?refresh=<key>` the daemon
 * re-runs that seat's sign-in check and waits for it, at most 20 s, before answering (A3b); 400
 * when the key is not a roster seat.
 */
export interface RosterResponse {
  roster: RosterSeat[];
  /** Present on a `?refresh=` read: `probed` — the answer is fresh; `timed_out` — no fresh answer:
   *  the check is still running (it keeps going), or it finished and could not tell (a status command
   *  that timed out); either way the roster shows the last reading; `not_probed` — the seat has no
   *  sign-in check (it reads its credential file). */
  refresh?: { key: string; outcome: 'probed' | 'timed_out' | 'not_probed' };
}

/** The engine's governance class names (IG1-core-3). */
export type EngineGovernanceClass = 'acp_input_governance' | 'os_sandbox' | 'none';

/** `unscoped` — no repository; `scoped` — several repositories or a project (the run binds none);
 *  `scoped_bound` — one repository (the run is bound to its worktree; every build run). */
export type GovernanceScopeKind = 'unscoped' | 'scoped' | 'scoped_bound';

/**
 * (api-types 0.97.0, IG1-crew-1) The governance MODE a seat runs under — what fences its tool
 * calls. `admitted`: an ACP adapter sends every tool call through the engine's per-call gate (and
 * a pinned build verified); `os_sandbox`: an OS write floor contains it — `source` names the floor
 * (`seat_record` = `acp.os_sandbox`, `self` = codex's own `--sandbox`, `repo_boundary` = the
 * engine's boundary around a run bound to one repository) — not a per-call gate, not a read or
 * network jail; `none`: only the command-text fences. `reason` says why in the operator's words
 * (codex: no per-call adapter exists to admit).
 */
export interface SeatGovernanceMode {
  mode: 'admitted' | 'os_sandbox' | 'none';
  class: EngineGovernanceClass | null;
  source: 'acp_input_governance' | 'seat_record' | 'self' | 'repo_boundary' | 'none';
  reason: string;
  /** The roots the mode holds writes/reads to. On the roster these are labels (`<run worktree>`);
   *  on a run's record, paths. */
  fence: { write_roots: string[]; read_roots: string[]; network: 'open' };
}

/**
 * One pinned seat's `--version` reading (core#581): `RosterSeat.version_pin` and
 * `AcpCliDiagnostics.versionPin`. Read the way the engine's spawn-time check reads it: the pin
 * matches only the first line of `--version`, trimmed; `observed` is the first non-empty line,
 * `null` when the binary did not answer.
 */
export interface SeatVersionPin {
  cli: string;
  binary: string;
  pinned: string;
  observed: string | null;
  matched: boolean;
  governanceClaimed: boolean;
  /** The operator-facing reason when a governed seat's pin does not hold; else `null`. */
  disclosure: string | null;
}

/** `RosterSeat.council_bench` (api-types 0.35.0).
 *  @deprecated ABSENT from crew 0.7.36 (see {@link RosterSeat.council_bench}); removed one minor later. */
export interface RosterSeatCouncilBench {
  /** Primary ballot failures inside the window. */
  failures: number;
  /** The last failure's `councilSeatFailed.kind`. */
  last_kind: string;
  /** ISO-8601 of the last failure. */
  last_at: string;
  /** The run the last failure happened in, when the frame named one. */
  last_run?: string;
  /** A bounded excerpt of the last failure's detail / stderr, when there was one. */
  last_detail?: string;
  /** The rolling window the failures were counted over, ms. */
  window_ms: number;
}

/**
 * `GET /roster/record?days=N[&project=<id>]` (api-types 0.52.0): each seat's record over the last N days
 * (default 7, max 90 from api-types 0.113.0; was 30), folded from the runs' durable event logs (studio's
 * weekly 1:1 per agent; the dashboards sum `costUsd` across seats for a window's spend). Nothing new is
 * stored; the window is by event time. A unit's seat is `unitDistributed.cli` (moved by
 * `unitReassigned.newCli`), else the unit row's `assigned_cli`. 503 when the engine has no event-log
 * read binding (a missing binding is not an empty week).
 */
export interface SeatRecordResponse {
  days: number;
  /**
   * (api-types 0.113.0) The project the read was scoped to (`?project=<id>`: only that project's runs
   * were folded). ABSENT on an unscoped read AND on a daemon before the parameter, which ignores it and
   * answers for every run: trust a project-scoped spend only when this echoes the id you asked for.
   */
  project?: string;
  /** Window start, unix MILLIS. */
  since: number;
  /** Window end (the read time), unix MILLIS. */
  until: number;
  /** Runs whose event log was read. */
  runsRead: number;
  /** True when the daemon's per-read run cap cut the read (the oldest runs in the window were skipped). */
  truncated: boolean;
  /** Seats with any record in the window, by key. A roster seat absent here had no units and no bench. */
  seats: SeatRecord[];
}

/** One seat's week (`SeatRecordResponse.seats[]`). */
export interface SeatRecord {
  /** The roster key. */
  cli: string;
  /** Distinct units the seat was dispatched on in the window. */
  units: number;
  /** Units of this seat with a gate evaluation in the window. */
  gated: number;
  /** Of `gated`: the FIRST evaluation passed (`gateEvaluated.combined` and no `denial`). */
  firstPass: number;
  /** Units the seat ran first that were dispatched again (a retry or a send-back) or given a `unitReworkAmended`. */
  rework: number;
  /** Distinct units that went quiet (`workerStalled`, engine or daemon watchdog) while the seat ran them. */
  stalls: number;
  /** Runs in the window whose `benched_seats` names the seat. */
  benched: number;
  /** Bench reason → runs. */
  benchReasons: Record<string, number>;
  /** Summed `cliUsage.costUsd` where a price was known; `null` when no usage frame carried one (never `0` for "unknown"). */
  costUsd: number | null;
  /** Usage frames that carried a price. */
  costedUsage: number;
  /** Phase (`phase_ref`, else `stage`) → the same counts, so a move can name the phase. */
  byPhase: Record<string, SeatPhaseRecord>;
}

/** One phase's slice of a {@link SeatRecord}. */
export interface SeatPhaseRecord {
  units: number;
  gated: number;
  firstPass: number;
  rework: number;
  stalls: number;
}

/** A seat's auth reading (`RosterSeat.auth`; api-types 0.35.0). */
export type SeatAuth = 'signed_in' | 'signed_out' | 'not_required' | 'unknown';

/** Body for `POST /open` — open a file/folder with the OS default application (crew#273). */
export interface OpenPathBody {
  /**
   * ABSOLUTE path to open. Validated daemon-side: it must resolve inside the run's workdir /
   * extra write roots (when `runId` is given) or a registered repo root — never an arbitrary path.
   */
  path: string;
  /** Widen validation to this run's workdir + extra write roots. Unknown id ⇒ 404. */
  runId?: string;
}

/**
 * Response of `GET /runs/:id/files?path=<abs>` (DES-FEEDBACK-002 CREW-1) — a capped, read-only
 * file read contained against the SAME root set `POST /open` validates (run workdir + extra
 * write roots + registered repo roots). 404 unknown run / missing file; 400 non-absolute path;
 * 403 outside every allowed root (fail-closed, symlink-safe).
 * (api-types 0.237.0, crew#2006) A finished run whose worktree was reaped is read from its run branch, the same
 * branch `GET /runs/:id/diff` reads (`source: 'branch'`); a path in neither is still 404. A directory, a submodule or a
 * symlink in the branch is 400.
 */
export interface RunFileContent {
  /** The resolved absolute path that was served. */
  path: string;
  /** UTF-8 file text — the first 512 KB when `truncated`, `""` when `binary`. */
  content: string;
  /** The file's FULL size in bytes (not the served slice's). */
  size: number;
  /** The file exceeds the 512 KB cap and `content` holds only the first 512 KB. */
  truncated: boolean;
  /** NUL byte in the first 8 KB — render "binary file · open externally", never the content. */
  binary: boolean;
  /** (api-types 0.237.0, crew#2006) Optional. `'branch'`: read from the run branch because the run's worktree is
   *  gone (the run's committed work, not any uncommitted state it had). ABSENT: read from the file on disk. */
  source?: 'branch';
  /** (api-types 0.237.0, crew#2006) With `source: 'branch'`: the branch read, as `RunDiff.branch` names it. */
  branch?: string;
}

/**
 * Response of `GET /runs/:id/diff` / `GET /runs/:id/diff?path=<abs>` (DES-FEEDBACK-002 CREW-1) —
 * the run worktree's unified diff against HEAD (staged + unstaged), with untracked files appended
 * as all-addition `--no-index` hunks. `diff: ""` = clean tree (a real answer, not an error).
 * 404 unknown run; 409 when the run has no workdir or it no longer exists; with `path`, the same
 * 400/403 containment as `RunFileContent`.
 */
export interface RunDiff {
  /** Unified diff text (`git diff --no-color --no-ext-diff HEAD`), cut at 1 MB when `truncated`. */
  diff: string;
  /** The diff exceeded the 1 MB output cap and was cut (or, crew#790, ran out of its time budget). */
  truncated: boolean;
  /**
   * Where the diff was read from (wave 6, F-7R2-013; api-types 0.36.0): `worktree` — the live run
   * worktree (staged + unstaged + untracked; the pre-0.36 answer); `branch` — the run's retained
   * `wicked/<id>` branch in the REGISTERED repository, diffed against its base, served when the
   * engine has reaped the worktree (a completed run) so the files view never goes dark at
   * completion. A pre-0.36 daemon omits the field and answers 409 for a reaped worktree; 409 now
   * means "no worktree AND no run branch" (nothing was ever committed for the run).
   */
  source?: 'worktree' | 'branch';
  /** `source: 'branch'` — the run branch the diff was read from. */
  branch?: string;
  /** `source: 'branch'` — the base commit the branch was diffed against: the engine's recorded
   *  `AgentSession.base_commit` when it has one, else the branch's merge-base with the default
   *  branch; `?base=<ref>` overrides it with a plain in-repo ref. `source: 'worktree'` (crew#790)
   *  — present when no `?base=` was sent and the worktree was diffed against the recorded
   *  `base_commit` (committed AND uncommitted run work); absent when the baseline was HEAD (no
   *  recorded base, or it does not resolve in the worktree). `truncated` is also `true` when the
   *  untracked-file pass stopped at its time budget on a busy host; a git stopped before it
   *  answered is 503 `{ code: "diff_busy" }` with `Retry-After`. */
  base?: string;
}

/**
 * The daemon's cached open-gate record (`GET /runs/:id/gate`, DES-STUDIO-001 §3.3).
 *
 * (api-types 0.132.0) The read answers **503** `{ error, code: 'gate_unstable' }` when live gate
 * events kept landing while the daemon read the run's record and nothing could be verified — retry
 * — and **409** `{ error, code: 'gate_unknown' }` when the engine's open gate rows disagree on the
 * ord. It also answers **503** `{ error, code: 'gate_actions_unavailable' }` with `Retry-After` when the
 * engine's action list could not be read: a thrown read (after one retry), or another ord than the gate's while
 * a gate row is open. Only when a durable re-read still shows no open row is the gate served without
 * `actions`. A run with no cached gate and no open gate is 404. It serves the newest of the agreeing
 * rows: the one a decision is judged by.
 * A decision is never authorized from this record: see {@link GateDecision.ord}.
 */
export interface GateInfo {
  runId: string;
  ord: number;
  prompt: string;
  lifecycle: string;
  receivedAt: string;
  /**
   * Refusal-detection warning (issue #419, api-types 0.20.0). Present ONLY when the gate prompt
   * reads as a pure sandbox/tool refusal — the worker reported it could not act, with no sign of
   * productive work — so an operator does not approve a refusal as if it were work. Additive and
   * advisory: it never gates a decision, and is omitted entirely on a normal gate.
   */
  refusal?: { matched: boolean; reason: string };
  /**
   * (api-types 0.124.0) WHY the run paused — the `awaitingHuman.gateKind` the live frame carried
   * (`deliver`, `escalation`, `plan_approval`, …), or the durable row's `gate_kind` after a restart.
   * A refused hand-over parks at an `escalation` whose `ord` is still the deliver unit: read the
   * kind, never infer it from the unit. ABSENT on an older daemon and when the engine did not say.
   */
  gateKind?: string;
  /**
   * (api-types 0.132.0; issue #969) The answer tokens the engine offered on this gate — mirrors the
   * opening `awaitingHuman.choices` (e.g. a `team_dispute` gate's
   * `['approve', 'request_changes', 'reject']`), so a client that missed the live frame (reload,
   * late join, second tab) renders the same answers. ABSENT on an older daemon and when the engine
   * offered none; never empty.
   */
  choices?: string[];
  /**
   * (api-types 0.132.0; issue #969) The index into {@link GateInfo.choices} of the engine's
   * recommended answer — mirrors `awaitingHuman.recommended`. ABSENT on an older daemon, when the
   * engine recommended none, and whenever `choices` is absent.
   */
  recommended?: number;
  /**
   * (api-types 0.231.0, crew#1698, core#1808) Which OPENING of the gate this is: a gate that closed and re-opened at
   * the same ord (a re-ask after a send-back, a retry that lands on a new gate) is another opening. Send it back with
   * the answer (`GateDecision.gateSeq`, `ResumeRequest.gateSeq`, `ReassignRequest.gateSeq`). ABSENT on an older daemon
   * or engine, and on a gate the engine did not number.
   */
  gateSeq?: number;
  /** (crew ≥ 0.9.0) The gated unit's persisted receipt (`WorkUnit.assurance`) — what assured the
   *  work this gate asks about. `null` when the unit carries none (no gate evaluated it yet, or an
   *  older engine); ABSENT on an older daemon. */
  assurance?: AssuranceReceipt | null;
  /**
   * (api-types 0.134.0) On a gate whose unit no judge could rule on (`denial.source:
   * 'judge_unavailable'`): whether its JUDGE CAN BE RE-RUN NOW — `{approve: true, action:
   * 'rejudge'}` ({@link GateDecision.action}) — and which seats the engine's judge selection would
   * draw from. ABSENT on every other gate, on an older daemon, and on an engine without the
   * readiness read (then `rejudge` is not offered).
   */
  rejudge?: RejudgeOffer;
  /**
   * (api-types 0.146.0; studio#923) On a DELIVER gate whose delivery QE acceptance refuses (no
   * attributed PASS, an INCONCLUSIVE or unbound review, a FAIL): the operator's skip of QE
   * acceptance IN PLACE, on this gate — no relaunch. Answer it with
   * `POST /runs/:id/gate {approve: true, action: 'skip_qe', amend: '<reason>', ord}` (the reason is
   * required). The run's QE decision becomes `skipped` by the operator and the delivery goes,
   * labelled "QE acceptance skipped by operator: <reason>" on the run, every later gate and the
   * delivery. Only a human operator may take it: an operator-trust actor that is not human (a seat's
   * token, a standing order) gets a 403 `{code: 'human_operator_only'}`, audited as
   * `gate.skip_qe_refused`; an actor below operator trust is refused 403 by the daemon's trust check
   * before the route runs, as for every gate answer. The skip is audited as `gate.qe_skipped`. Read each time: ABSENT once QE passes, on every
   * other gate, on a run that does not require QE acceptance, and on an older daemon.
   */
  skipQe?: SkipQeOffer;
  /**
   * (api-types 0.211.0; crew#1512, studio#1170) EVERY ANSWER THIS GATE TAKES NOW — the engine's own list
   * (wicked-core `gate_actions`: each candidate answer run through the decision path's own pre-checks),
   * less what crew itself refuses here (an approve, or a reassign, that the delivery checks refuse; a
   * reassign on a steering-author run). A skin renders exactly these: no answer the engine refuses, none
   * it takes left out, each labelled by its {@link GateAction.intent}. Read each time (a rule skipped, a
   * seat signed in or a QE PASS recorded since the pause changes it). An EMPTY array means nothing is
   * answerable right now (a team fact still publishing). ABSENT on an engine without the read: then fall
   * back to `choices` / `rejudge` / `skipQe` and the prompt, as before.
   */
  actions?: GateAction[];
  /** (api-types 0.211.0) A `plan_approval` gate's held plan revision, beside {@link GateInfo.actions}: what a plan
   *  answer's `planRev` names. ABSENT on every other gate, and whenever `actions` is absent. */
  planRev?: number;
}

/**
 * (api-types 0.211.0; crew#1512) One answer an open gate takes ({@link GateInfo.actions}).
 *
 * How it is sent: `approve` → `POST /runs/:id/gate {approve: true, ord}`; `reject` → `{approve: false, ord}`;
 * `request_changes` → `{approve: false, action: 'request_changes', ord}`; `reassign` →
 * `POST /runs/:id/reassign {cli, note?}` with `cli` one of {@link GateAction.seats} (it re-seats the gated unit,
 * then approves the gate); every other token → `{approve: true, action: <token>, ord}`. A plan gate's answers
 * (`needsPlanRev`) also send `planRev`, the held revision ({@link GateInfo.planRev}, the one the person was shown);
 * `edit_plan` sends `plan`.
 * The note, reason or rationale rides `amend` (a reassign's rides `note`); `skip_rules` sends `skipRules`, one
 * reason per rule id named in {@link GateAction.rules}. `use_stand_ins` (api-types 0.231.0, a `stand_in_needed`
 * gate; a person's answer, `humanOnly`) also sends `scope` (`'job'` | `'always'`, one listed action draws both).
 * Any answer may send `gateSeq` ({@link GateInfo.gateSeq}), the opening the person was shown.
 */
export interface GateAction {
  /**
   * The token: `approve` | `reject` | `request_changes` | `edit_plan` | `reassign` | a {@link GateDecision.action}
   * (`retry_qe`, `rejudge`, `retry_rules`, `skip_rules`, `skip_qe`, `operator_judgment`, `extend`, `targeted`,
   * `accept_partial`, `accept_suggestion`, `amend_intent`, `consent:<id>`, a loop's choice).
   */
  action: string;
  /**
   * What it does AT THIS GATE — the label comes from here, never from the prompt or the token alone:
   * `continue` (the step runs on), `retry` (the denied step runs again), `land_with_carried_items` (the capped
   * review's approve: the step counts over its FAIL, items carried), `operator_judgment` (no judge or QE reviewer
   * could rule: the person's approve is the judgment), `accept_work` (a team dispute's approve: the disputed work counts),
   * `continue_team` (a team transport pause's approve: the missing team step is published), `deliver`, `complete`,
   * `approve_plan`, `send_back`, `stop`,
   * `reseat_and_retry` (reassign), `consent_choice`, or the action token itself for every named arm.
   */
  intent: string;
  /** The operator's words: `none` (send none; the engine refuses one), `optional`, or `required`. */
  note: 'none' | 'optional' | 'required';
  /** PRESENT only when a note changes what the answer does: `floor_fix` (an approve with a note at a read-only
   *  phase's floor gate sends the note to a seat that can write, then re-runs the floor), `send_back` (a team
   *  dispute's approve with a note sends the work back). */
  noteIntent?: string;
  /** `reassign` only: the seats the engine re-seats the gated unit on now (never the work's author under a
   *  distinct-evaluator contract, a ballot-only seat, or the unit's own seat), roster order. */
  seats?: string[];
  /** `reassign` only: which of {@link GateAction.seats} this run has benched — taken on purpose (a seat signed back
   *  in), so a skin says so beside it. */
  benchedSeats?: string[];
  /** `skip_rules` only: the rule ids a skip may name (unchecked, disputed or waivable rows). */
  rules?: string[];
  /** A plan gate's answer names the held plan revision it answers (`planRev`) — every one, reject included. */
  needsPlanRev?: true;
  /** (crew) Only a human operator may take it: any other actor is answered 403 `human_operator_only`. */
  humanOnly?: true;
}

/**
 * (api-types 0.146.0; studio#923) The operator's in-place QE skip a deliver gate offers
 * ({@link GateInfo.skipQe}). `action` is the stable choice key (the {@link GateDecision.action}
 * token); `qeAcceptance` is the check that refuses the delivery now, so the card can say why (an
 * INCONCLUSIVE review means a re-run of QE may hit the same wall).
 */
export interface SkipQeOffer {
  action: 'skip_qe';
  /** Always `true`: `amend` must carry a non-empty reason (a 400 otherwise). */
  reasonRequired: true;
  /** Always `'human_operator'`: who may take it. */
  actor: 'human_operator';
  /** The label the skip carries: `QE acceptance skipped by operator`. */
  label: string;
  qeAcceptance: QeAcceptanceCheck;
}

/**
 * (api-types 0.134.0) Whether a `judge_unavailable` gate's judge can be re-run now. `available` —
 * the engine's judge selection names at least one seat (`eligible`, rotation order, fallback judges
 * last): `rejudge` re-arms the judge on the same work (the step does not run again; deny-dominates
 * still folds the result). Otherwise `missing` says which of the run's seats cannot judge this work,
 * and why — what to fix before re-running it.
 */
export interface RejudgeOffer {
  available: boolean;
  eligible: string[];
  missing: RejudgeMissingSeat[];
}

/** One run seat that cannot judge the gated work now, and why, in the engine's words (`built this
 *  work`, `benched for this run: quota_exhausted …`, `not usable now: signed out`). */
export interface RejudgeMissingSeat {
  seat: string;
  reason: string;
}

/**
 * The 200 body of `POST /runs/:id/gate` (and of a gated `POST /runs/:id/resume`). `assurance`
 * (crew ≥ 0.9.0) is the gated unit's receipt as it stood when the decision was taken; `null` when
 * the unit carried none. A DELIVER gate's approve also carries `delivery` (its QE acceptance check).
 */
export interface GateDecisionResult {
  status: SessionStatus;
  landing?: SteeringLandingResult;
  assurance?: AssuranceReceipt | null;
  delivery?: { qeAcceptance: QeAcceptanceCheck | null };
  /** (api-types 0.231.0, DES-STANDIN-001 §3.10) A `use_stand_ins` answer with `scope: 'always'`: whether the
   *  `standInReview: 'always'` setting was saved beside the grant. The grant took either way. */
  standInReview?: 'saved' | 'failed';
}

/** Approve / reject payload for the steering gate (`POST /runs/:id/gate`). On a
 *  `steering-author` propose gate, an approve — amend note or not — also LANDS the proposal
 *  into the rules store and the 200 body carries a {@link SteeringLandingResult}; the amend
 *  steers the RUN's continuation, never the landed rule text (crew#388). */
export interface GateDecision {
  approve: boolean;
  amend?: string;
  /**
   * The decision ARM (api-types 0.38.0, additive; DES-L1 PR-1B / crew PR-2, crew ≥ 0.7.36 on
   * wicked-core-ts ≥ 0.7.27). Absent = today's two-arm mapping: `approve: true` approves (retry
   * the same unit, `amend` steers it), `approve: false` rejects (cancels the run, keeps a dirty
   * worktree). `'request_changes'` — an ESCALATION gate only: rewind to the most recent creator
   * phase at or before the gated unit, hand it the evaluator's findings (+ `amend` as the note)
   * and re-dispatch it (`unitReworkAmended{scope: 'request_changes'}` → `resumed` →
   * `unitDispatched{attempt: last + 1}`); requires `approve: false` — a disagreement between
   * `action` and `approve` answers 400, a gate with no creator phase before it 409. An older
   * daemon's strict schema rejects the key with a 400 — omit it against such servers.
   *
   * The ESCALATION arms (additive; wicked-core#469 / #467, engine ≥ the core-ts release after
   * 0.7.30): all require `approve: true` and take no `amend` / `amendScope` / `plan` (a 400
   * otherwise). `'extend'` | `'targeted'` | `'accept_partial'` answer the escalation gate of a
   * repo-checks floor that did not finish (`gateEscalated.denialSource: 'repo_checks_timeout'`):
   * the engine re-runs the floor on the tree as it stands — the seat does not run again — with
   * every check under 2× its bound, with the repo's declared `test_targeted` in place of the full
   * test set, or with the checks that did not finish waived; the re-run goes through the ordinary
   * gate and waived checks are named in `gateEvaluated.floorNote`. `'targeted'` with no targeted
   * command (the floor report has no `targeted_test`) is refused, a 409, and the gate stays open
   * (wicked-core#1392, core-ts ≥ 0.15.38; before, it waived the test set): `'accept_partial'` is
   * the explicit, labelled waiver. `'accept_suggestion'` answers an evaluator's worktree-guard denial
   * whose edit was restored and pinned (`gateEscalated.suggestionRef`): the engine applies the
   * pinned edit and rewinds to the creator (`unitReworkAmended{scope: 'accept_suggestion'}`).
   * The engine refuses each at any other gate — a 409 — and the gate stays open.
   *
   * `'amend_intent'` (additive; wicked-core#555, engine ≥ the core-ts release after 0.7.30)
   * approves the gate AND AMENDS THE RUN'S INTENT: `amend` carries what the acceptance list now
   * says (required, non-empty), `approve: true`, and no `amendScope` — the scope IS every unit at
   * or after the cursor, which is what makes it reach the LATER EVALUATOR. Before it, nothing
   * amended the list an evaluator is handed, so a mid-run descope could only end in a relaunch.
   * The engine appends the text to those units' descriptions, records it on the run
   * (`AgentSession.intent_amendments`) and emits `intentAmended`. Refused at a plan or team gate,
   * and with empty text — a 409 with the gate left open.
   */
  action?:
    | 'approve'
    | 'request_changes'
    | 'reject'
    | 'edit_plan'
    | 'extend'
    | 'targeted'
    | 'accept_partial'
    | 'accept_suggestion'
    | 'amend_intent'
    /** (api-types 0.134.0) RE-RUN THE JUDGE of a `judge_unavailable` gate, with `approve: true` and
     *  nothing else: the engine re-arms the judge on the same work with the run's roster as it
     *  stands now (never the work's authors or the pinned validator's author), records
     *  {@link JudgeRerunRequestedEvent} and re-dispatches the unit WITHOUT running its seat; the
     *  ordinary fold judges the result, so a REJECT, a failed floor or another seatless judge denies
     *  again. Refused (409, gate left open) at any other gate and when no judge seat is eligible —
     *  {@link GateInfo.rejudge} says beforehand. Unlike a plain approve there, it is never the
     *  operator's own judgment. */
    | 'rejudge'
    /** (api-types 0.135.0, operator ruling 2026-10-21) APPROVE AS YOUR OWN JUDGMENT at the
     *  escalation gate of a FAILED REPO-CHECKS FLOOR (`gateEscalated.condition: 'floor_failed'`,
     *  `denialSource: 'repo_checks' | 'repo_checks_timeout'`), with `approve: true` and the written
     *  rationale in `amend` — required, non-empty (a 400 otherwise); no `amendScope` or `plan`. The
     *  operator judges from the evidence that the failures are not the work's (load flakes,
     *  pre-existing reds): the unit counts as it stands, its gate receipt records an
     *  {@link OperatorJudgment} with `floorOverride` set (the floor result it overrode, labelled
     *  "floor overridden by operator"), and the run ({@link RunAssurance.floorOverrides}) and the
     *  delivery carry the label. It overrides the floor ONLY: the engine refuses it (409, gate left
     *  open) when any other layer of the same gate also denied, on a team member's step, on a tool or
     *  deliver step and at every other gate. QE acceptance is never waived by it — a run that
     *  requires it still needs its PASS before delivery. Engine: wicked-core-ts after 0.15.6. */
    | 'operator_judgment'
    /** (j4-gates) SKIP QE ACCEPTANCE at a gate, with `approve: true` and the written reason in
     *  `amend` — required, non-empty (a 400 otherwise); no `amendScope` or `plan`. The launch's
     *  `skipQeAcceptance`, given later: the run's QE decision becomes `skipped` by the operator
     *  ("QE acceptance skipped by operator: <reason>"), labelled on the run, every later gate and the
     *  delivery. The engine answers three gates: the gate before the deliver step (the delivery goes
     *  without a QE PASS; {@link GateDecisionResult} `delivery.qeAcceptance.status: 'skipped'`), the
     *  escalation gate of a unit only the isolated QE reviewer denied (the unit counts), and a failed
     *  repo-checks floor's gate with a QE layer behind it (the gate re-opens on the floor alone, where
     *  `operator_judgment` then applies). Refused (409, gate left open) at every other gate and on a
     *  run that does not require QE acceptance. Engine: wicked-core-ts after 0.16.3. */
    | 'skip_qe'
    /** (api-types 0.190.0, DES-RULE-CHECK-001 S2) At a gate held or denied by the steering-rule
     *  check, with `approve: true` and no `amend` / `amendScope` / `plan`: RE-RUN THE RULE CHECK on
     *  the same work (the step's seat does not run again; every verdict whose rule and evidence are
     *  unchanged is reused, a council ruling included; a `disputed` row goes to a council again,
     *  within the run's budget). (api-types 0.193.0, wicked-core-ts ≥ 0.15.30) Taken wherever a rule
     *  layer (`rules_unchecked` or `rule_check`) is in the gated unit's denial record, the winning
     *  denial or one behind it, so also behind a reviewer's FAIL and at `review_adjudication`. The
     *  engine refuses it at any other gate (409). */
    | 'retry_rules'
    /** (api-types 0.190.0) SKIP STEERING RULES THE GATE HOLDS, each with the person's written reason
     *  in {@link GateDecision.skipRules} (required), `approve: true`, no `amend` / `amendScope` /
     *  `plan`; then the check re-runs. A skipped rule's row is `skipped`, labelled with its reason on
     *  the gate receipt and the delivery; it resolves only that rule (every other layer of the gate
     *  still denies). Only a rule held as `unchecked`, `waived` (the confirm) or (api-types 0.193.0,
     *  wicked-core-ts ≥ 0.15.30) `disputed` can be skipped: a skip naming a `broken` row (a council's
     *  ruling included) is refused, 409, gate left open. The human operator's call alone (a seat or
     *  standing order: 403 `human_operator_only`). Taken where `retry_rules` is; refused (409, gate
     *  left open) at any other gate. */
    | 'skip_rules'
    /** (api-types 0.195.0, e2e-1105 F23) REDO THE QE CHECK, with `approve: true` and no `amend` / `amendScope` /
     *  `plan`, at the escalation gate of the run's QE step whose isolated reviewer gave NO VERDICT on the work: it
     *  recorded INCONCLUSIVE (it could not run its checks), no reviewer seat could run, or no verdict could be bound.
     *  The engine runs the QE step again from fresh evidence (the QE run it redoes is retired, never resumed) and a new
     *  isolated reviewer session judges it, trying a seat that gave no verdict on that tree last within its tier (distinct,
     *  then the QE executor's seat, then reduced assurance); who may review is
     *  unchanged (never an author of the work outside reduced assurance). It is NEVER a verdict: no operator judgment
     *  is recorded, the run's QE decision stays required, and only that reviewer's bound PASS counts the step
     *  (deny-dominates). At most 2 redos per QE step and tree. Refused (409, gate left open) at any other gate, for a
     *  recorded FAIL, at the cap, and when no reviewer seat can run now. A plain approve there is unchanged: at an
     *  INCONCLUSIVE or no-reviewer gate it is the operator's own judgment (labelled), at a gate whose verdict could not be
     *  bound it re-runs the QE step (resuming its evidence), and an Apps publish's QE layer keeps its retry. Engine: wicked-core core#1312 (the core-ts release after 0.15.31). */
    | 'retry_qe'
    /** (api-types 0.231.0, DES-STANDIN-001 §3.8, §3.10) USE STAND-INS at a `stand_in_needed` gate (`gateEscalated
     *  .condition: 'stand_in_needed'`: an independent check found no helper that did not build the work, and nobody
     *  had consented to stand-ins), with `approve: true`, {@link GateDecision.scope} and nothing else. Human only (a
     *  worker's bearer or a standing order is refused 403). The daemon records the person's consent on the run
     *  (`via: 'grant'`) and exactly the held check continues on a stand-in; `scope: 'always'` also turns on
     *  {@link SystemSettings.standInReview}. A plain approve there retries on real helpers first; reject stops the
     *  run. Refused (409, gate left open) at any other gate. Engine: wicked-core-ts `grantStandIns`. */
    | 'use_stand_ins'
    /** (core#820) A `consent` gate's choice from its dry-run plan (`awaitingHuman.choices`), with
     *  `approve: true`: `consent:worker` (the default), `consent:operator`, …; `reject` declines. */
    | `consent:${string}`;
  /**
   * Where an approve's `amend` lands (api-types 0.38.0, additive; same release as `action`).
   * Absent = `'cursor'` (today: the gated unit's description). `'creator'` — the first creator
   * phase at or after the cursor receives it (`unitReworkAmended{scope: 'creator'}`) while the
   * cursor dispatches unamended: the intake steer that must reach the fix phase, not triage.
   * Identical text already present on the target is not appended twice. At a `plan_approval` gate
   * it does not apply (api-types 0.188.0): the note lands as {@link GateDecision.plan} says.
   */
  amendScope?: 'cursor' | 'creator';
  /** (api-types 0.231.0) With `action: 'use_stand_ins'` only (required there): stand-ins for this job, or for every
   *  job from now on. */
  scope?: 'job' | 'always';
  /**
   * Approve a `plan_approval` gate WITH AN EDIT (DES-TEAMING-002 §8.6, seam T3; additive; needs an
   * engine whose addon carries `Core.supportsPlanLaunch`). The edited plan: the engine publishes
   * `plan.proposed{by:"human", kind:"edit"}`, floor-fills it (phases below the floor are ADDED,
   * never refused) and accepts it as the next `plan_rev` — or refuses it (`plan.refused`) and
   * re-opens the gate under a new `gate_id`, answering `awaiting_human`. Requires `approve: true`
   * and `action` omitted or `'edit_plan'`; no `amendScope` (a 400). A plain approve (no `plan`)
   * releases the held plan as it is; `approve: false` rejects (cancels).
   *
   * THE OPERATOR'S NOTE (api-types 0.188.0, crew#1139; {@link HealthCapabilities.planGateNote}): `amend`
   * on a plan gate's approve, with or without `plan`, is carried to the steps the plan releases. It lands
   * once the answer applies (after an edit's re-plan, so on the edited plan's units) on the FIRST CREATOR
   * step at or after the cursor (`unitReworkAmended{scope: 'creator'}`), else on the cursor step
   * (`scope: 'cursor'`), and the gate's recorded answer carries it. A refused edit re-opens the gate and
   * lands nothing. An engine without it answers 501 for a note beside `plan` and 409 for one on a plain
   * approve, with the gate left open.
   */
  plan?: LaunchPlan;
  /**
   * The gate this decision answers — the unit `ord` its open gate paused before, as `GET
   * /runs/:id/gate` served it (api-types 0.44.0, additive). When present the daemon compares it to
   * the run's open gate and answers **409** `{ error, code: 'gate_changed', openOrd }` on a
   * mismatch, confirming nothing: the gate was answered elsewhere or replaced while the decision
   * waited (a skin's undo window). When the daemon cannot tell which gate is open it answers
   * **409** `{ error, code: 'gate_unknown' }` — refresh the gate and decide again. Absent = today's
   * behaviour (no gate check). (api-types 0.132.0) The comparison is made against the engine's
   * durable open gate rows, read under the run's decision lock immediately before the confirm —
   * never the daemon's gate cache — and judged by ORD AGREEMENT, not row count:
   * - no open gate row → **409** `gate_unknown`;
   * - open rows that disagree on the ord (the record is ambiguous) → **409** `gate_unknown`;
   * - the rows agree on an ord other than this one → **409** `gate_changed` with `openOrd`;
   * - the rows agree on this ord — one row or several (a keyed plan gate plus its recovery row) →
   *   authorized.
   * The same reading judges a decision without `ord` (ambiguous rows → `gate_unknown`) and a gated
   * `POST /runs/:id/resume` or `/reassign`.
   */
  ord?: number;
  /**
   * (api-types 0.192.0, DES-CATALOG-002 §4.6) At a `plan_approval` gate: the plan revision this answer was made on
   * (`RunTeamResponse.planRev`, the plan message's version). Passed with `ord` into the engine's own decision, which
   * compares both inside its serialized path: an answer to a replaced revision (a reopened gate on the same ord, a second
   * tab, a re-plan landing after the read, an Approve during re-planning) is **409** `gate_changed` with the current
   * plan (`openOrd`, `planRev`). On a run launched from a chat proposal (`AgentSession.from_proposal`) it is REQUIRED on
   * every approving plan answer and send-back (`request_changes` with the person's words in `amend`), whichever client
   * answers; a Reject (which cancels the run whatever revision it holds) need not carry it, and every other way to approve
   * that plan (a gated resume or reassign, a plan edit at the gate, a standing order) is refused there. On any other run
   * it is optional (the engine itself refuses a plan send-back without it). Send only where `chatJobProposals` is true.
   */
  planRev?: number;
  /**
   * (api-types 0.231.0, crew#1698, core#1808) The OPENING of the gate this answer was made on ({@link GateInfo.gateSeq},
   * `awaitingHuman.gateSeq`). A gate that closed and re-opened since, at the same ord too, is **409** `gate_changed`
   * with `openOrd` and `openGateSeq`. Optional: without it the ord check stands as before, and the daemon still binds
   * the engine's decision to the opening its record shows.
   */
  gateSeq?: number;
  /**
   * (api-types 0.156.0, DES-VOICE) The person answered by voice: studio matched the spoken words to this
   * answer, showed it on screen and the person confirmed it, then the usual undo window ran. Recorded on the
   * `gate.decided` audit line and {@link DecidedGate.input}; it grants nothing a typed answer does not.
   */
  input?: 'voice';
  /**
   * (api-types 0.160.0, program DES-LEARN §3.1) On a steering-author propose gate: the drafted rule ids
   * (`SteeringDraftResponse.rules[].id`) the person keeps. Only those land; the rest are declined
   * (`SteeringLandingResult.declinedIds`, audited `governance.steering.declined`). Absent = every drafted
   * rule lands. With a plain approve only (400 otherwise); **409** `no_draft` on a gate with no readable
   * draft, **409** `draft_changed` when an id is not in the draft as it reads now (the gate stays open).
   */
  keepRules?: string[];
  /** (api-types 0.190.0) With `action: 'skip_rules'` (and only with it): each held rule to skip
   *  (`unchecked`, `waived` or `disputed`), with the person's written reason (both non-empty, no rule
   *  twice). */
  skipRules?: RuleSkipAnswer[];
}

/**
 * A USER-COMPOSED plan (DES-TEAMING-002 §8.4, seam T3): ordered `steps[]` over the phase catalog,
 * the predicted `touch` set (the intent score's input: a plan with a creator step and no `touch`
 * scores 100, "no declared scope") and an optional MANUAL-mode floor `override` (refused in auto
 * mode). A step's `id` defaults to its catalog id. The ENGINE validates every key.
 */
export interface LaunchPlan {
  steps: Array<{ catalog: string; id?: string | undefined; [k: string]: unknown }>;
  touch?: string[];
  override?: TeamPlanOverride;
  /**
   * (DES-TEAMING-002 §6.1 `plan.proposed.monitors`; core ASK-K1b) How many members the plan asks
   * for; the supervisor seats `min(max(band monitors, asked), 3)`. An ask asks for one reviewer.
   */
  monitors?: { asked: number };
}

/** `POST /runs/:id/resume`. An absent or empty body remains valid. */
export interface ResumeRequest {
  /** The gate the decision was made on; mismatch 409 `gate_changed`. */
  ord?: number;
  /** (api-types 0.231.0, crew#1698) The opening of the gate the decision was made on ({@link GateInfo.gateSeq});
   *  mismatch 409 `gate_changed` (with `openGateSeq`). */
  gateSeq?: number;
}

/**
 * Body of `POST /runs/:id/reassign` — the manual operator lever that reassigns a wedged run's
 * cursor unit through the same engine path the stall-watchdog's automatic escalation uses
 * (crew#442). `cli` omitted lets the engine's council re-pick the seat; when present it must be
 * a seat in the run's own pool (`SessionView.clis`) or the route answers 400. On a run parked at a
 * gate with `cli` named (crew#1058), the unit is re-seated FIRST and the gate approved after: a seat
 * the engine refuses (see `WorkUnit.reassign_refused`) is a 409 with the gate still open.
 */
export interface ReassignRequest {
  /** The gate (or, for an executing reassign, the cursor unit) the decision was made on; mismatch 409 `gate_changed`. */
  ord?: number;
  /** (api-types 0.231.0, crew#1698) On a gated reassign: the opening of the gate it answers ({@link GateInfo.gateSeq});
   *  mismatch 409 `gate_changed` (with `openGateSeq`). */
  gateSeq?: number;
  cli?: string;
  /**
   * An operator note that rides the retry as the gate approve's amendment (crew#1153). Only a run
   * parked at a gate takes one — on an executing run a note is a 400. Trimmed; blank counts as
   * absent; over 8192 UTF-8 bytes is a 400.
   */
  note?: string;
}

/**
 * A CoreEvent frame as delivered verbatim over `/ws` — a tagged-JSON object
 * discriminated on `type` (wicked-core-ts `event_to_json`). The named optional
 * fields cover the frames the daemon and the studio inspect; the index
 * signature keeps the shape additive-safe so new variants pass through
 * untouched (DES-STUDIO-001 §2.1, §5.1).
 *
 * Exact per-frame shapes for consumers that narrow on `type`: the cockpit
 * {@link InsightEvent} union, the gate-evidence {@link GateEvidenceEvent}
 * union, and — typed in api-types 0.38.0 as the engine already emits them —
 * the 11-key {@link GateEscalatedEvent}, {@link SandboxPostureEvent} and
 * {@link WorktreeRetainedEvent}.
 */
export interface CoreEvent {
  type: string;
  session?: string;
  ord?: number;
  /** `awaitingHuman` (core#1808, api-types 0.231.0): which opening of the gate this is ({@link GateInfo.gateSeq}). */
  gateSeq?: number;
  prompt?: string;
  chunk?: string;
  allow?: boolean;
  cli?: string;
  description?: string;
  problem?: string;
  message?: string;
  /** `elicitationCreated` (DES-002): the id minted by the actor for this elicitation round. */
  elicitationId?: string;
  /** `elicitationCreated`: 'ask' for worker questions; chat refusal frames retain their source. */
  source?: 'ask' | ChatRefusalSource;
  /** The operator's accepted free-text or single-select answer. */
  answer?: string;
  heldMs?: number;
  /**
   * ask `elicitationCreated` (wicked-core, additive): the seat key that asked — the asking unit's
   * roster seat for that `attempt` (e.g. `pi`, `codex#2`). Absent for every other producer.
   */
  seat?: string;
  /** `elicitationCreated`: an ordered set of valid responses; `null` / absent = free-text. */
  options?: string[] | null;
  /** `elicitationCreated` (api-types 0.158.0): a multi-select's bounds (`propType: "array"`). Absent otherwise. */
  multi?: ElicitationMulti;
  /**
   * `elicitationCreated` (C3; wicked-core-ts >= 0.7.35, api-types 0.83.0): the index into `options`
   * of the option the PRODUCER of the options recommends (the field's JSON Schema `default`).
   * ABSENT ⇒ nothing is preselected.
   */
  recommended?: number;
  /**
   * `awaitingHuman{gateKind: 'consent'}` (core#820): the answer tokens the gate offers, from the
   * dry-run plan the gated unit depends on (`consent:<id>`…, `reject` last); `recommended` is then
   * the index of the plan's default choice. ABSENT on every other gate, and on a consent gate with
   * no plan (see `writeTargetsMissing`).
   */
  choices?: string[];
  /** `awaitingHuman{gateKind: 'consent'}` (core#820): each token's label (`reject` → "Decline"). */
  choiceLabels?: Record<string, string>;
  /** `awaitingHuman{gateKind: 'consent'}` (core#820): what each token would write (`reject` → `[]`). */
  writeTargets?: Record<string, ConsentWriteTarget[]>;
  /** `awaitingHuman{gateKind: 'consent'}` (core#820): the ord of the dry-run unit the plan came from. */
  writePlanOrd?: number;
  /** `awaitingHuman{gateKind: 'consent'}` (core#820): CLIs the plan leaves out, and why. */
  writeTargetsSkipped?: Array<{ cli: string; why: string }>;
  /**
   * `awaitingHuman{gateKind: 'consent'}` (crew#1424): what each editor or run plugin in an editor install plan
   * asks to do (garden `install.py --dry-run` `asks`, passed on by wicked-core), in manifest order. ABSENT when the
   * plan names none. Information for the person approving the install: the rows grant nothing, and each one is
   * allowed later in Plugins. A permission the install consent itself grants (garden `INSTALL_GRANTED`, e.g.
   * `mcp.session`, which has no Plugins switch) is never listed here: it is a `writeTargets` row on the
   * `EDITOR-GRANTS` rule. Crew relays the frame verbatim.
   */
  consentAsks?: Array<{ editor: string; permission: string; why: string }>;
  /** `awaitingHuman{gateKind: 'consent'}` (core#820): why no write targets are listed (no dry run
   *  ran before the gate, or it printed no plan); the gate is then a plain approve / reject. */
  writeTargetsMissing?: string;
  /**
   * `awaitingHuman{gateKind: 'repeat'}` (api-types 0.163.0, domain-graph-3): a loop step's ask —
   * its command's progress line ("Mapping wicked-crew · 3% → 23% · target 80% · page 21 · budget
   * reached …"). The ask's answers ride `choices` (`consent:<id>`…, `reject` = stop, the run ends
   * and what it did is kept), `choiceLabels` and `recommended`, as on a consent gate.
   */
  repeatLine?: string;
  /** PTY terminal frames (`terminalOpened`/`terminalOutput`/`terminalExited`): the terminal id. */
  id?: string;
  /**
   * A monotonic counter — but of WHAT depends on where the event came from, and the two never
   * appear together, so there is exactly one right reading per event:
   *
   * - **live `/ws` frame** — `terminalOutput` only, and it counts within that one terminal
   *   (`actor.rs` `TerminalState::next_seq`). Two terminals both start at 0; comparing their `seq`
   *   values means nothing.
   * - **entry from `runEvents`** — the durable log's own envelope counter, process-wide and stamped
   *   at emit (`event_log.rs` `SEQ`), which is what `read_run` sorts on. It totals-orders a run,
   *   which `ts` alone cannot: a burst from one actor turn shares a millisecond.
   *
   * They cannot collide, because `terminalOutput` is classed high-volume and is **never written to
   * the log** — so no payload ever carries both meanings. What that does forbid is merging the two
   * sources and sorting the result on this field: a live per-terminal 3 is not comparable to a
   * replayed envelope 4700. Sort a replay by `seq`; order live frames by arrival, per terminal id.
   */
  seq?: number;
  /** Capture time, epoch millis. Present ONLY on entries replayed from the durable event log
   *  (`runEvents` / `GET /runs/:id/events`); live `/ws` frames are not stamped, because for those
   *  the arrival IS the time. */
  ts?: number;
  /** `terminalOutput`: raw PTY bytes, base64-encoded (decode → send to the owning socket). */
  bytesB64?: string;
  /** `terminalOpened`: the working directory the PTY was opened in. */
  cwd?: string;
  // ── DES-STUDIO-COCKPIT-001 §3 B-events (Phase B insight wires) ──
  /** `unitDispatched`/`cliUsage`/ask `elicitationCreated`: 0-based dispatch attempt (`>0` = a re-dispatch / rework). */
  attempt?: number;
  /** `cliUsage`: prompt/input tokens for the unit run. */
  inputTokens?: number;
  /** `cliUsage`: completion/output tokens for the unit run. */
  outputTokens?: number;
  /** `cliUsage`: dollar cost when the CLI reports it (claude) or a price table resolves it; else `null`. */
  costUsd?: number | null;
  /** `dataUsed`: the data files the unit's CLI touched (`tool_use` file paths). */
  files?: string[];
  /** `gateEvaluated`: the gated criterion — `null` when the phase was UNGATED (no deterministic floor). */
  criterion?: string | null;
  /** `gateEvaluated`: `true` iff a pinned validator gated this unit (else the phase is ungated). */
  hasDeterministicFloor?: boolean;
  /** `gateEvaluated`: whether the deterministic (layer-1) floor passed (vacuous when no floor). */
  deterministicPass?: boolean;
  /** `gateEvaluated`: the agent (layer-2) judge's verdict when one ran, else `null`. */
  agentVerdict?: string | null;
  /** `gateEvaluated`: the agent judge's reasoning when one ran, else `null`. */
  agentReasoning?: string | null;
  /** `gateEvaluated`: the evaluator≠creator second-pass result — `null` when that layer did not run. */
  evaluatorPass?: boolean | null;
  /**
   * `gateEvaluated`: policy ids the second pass applied. EMPTY alongside `evaluatorPass: true`
   * means nothing applied, so the pass is a vacuous default-allow rather than an enforced
   * approval (FINDING-025). The layer-3 analogue of `hasDeterministicFloor`.
   */
  evaluatorPolicies?: string[];
  /** `gateEvaluated`: the WINNING denial's reason when `combined === false`, else `null`. */
  denialReason?: string | null;
  /** `gateEvaluated`: the final deny-dominant decision over all layers (mirrors `gateDecided.allow`). */
  combined?: boolean;
  /** `gateEvaluated` (wicked-core#431, api-types 0.33.0): WHO rendered `agentVerdict` — the council seat key
   *  the layer-2 judge ran under; `null` when no judge ran, and on the bus-mediated path. */
  judgeCli?: string | null;
  /** `gateEvaluated` (wicked-core#431): whether that judge was identity-distinct from the work's author
   *  (`true` = the rotation pick, `false` = the single default runner); `null` when no judge ran. */
  judgeDistinct?: boolean | null;
  // sessionStarted enrichment fields (snake_case — serde wire names)
  workflow_id?: string | null;
  cli_count?: number;
  governed?: boolean;
  entity_mode?: string;
  // workflowSelected (EVT-001) — camelCase per event_to_json
  workflowId?: string;
  unitCount?: number;
  // unitReworkAmended (EVT-012)
  amendment?: string;
  updatedDescription?: string;
  // unitOutputCaptured (EVT-013)
  outputBytes?: number;
  /**
   * How the worker step finished. `'elicitation_failed'` (DES-002) and `'timed_out'` (perf#4 —
   * the ENGINE's own turn ceiling, `WICKED_UNIT_TIMEOUT_SECS`) widen the original trio.
   * `'timed_out'` vs `'cancelled'` is THE wire distinction between the platform's deadline and
   * an operator cancel: automation may key recovery on `'timed_out'`, and must treat
   * `'cancelled'` as final. Older engines never send the newer values — consumers keying on
   * them degrade to doing nothing, which is the safe direction.
   */
  stepStatus?: 'ok' | 'failed' | 'cancelled' | 'elicitation_failed' | 'timed_out';
  /** `unitOutputDelta` (api-types 0.5.1): one streamed chunk of a worker's live output text. */
  text?: string;
  // unitPlanned enrichment fields — the wire spelling is camelCase (event_to_json);
  // the snake_case variants are kept for older daemons.
  stage?: string;
  skill_ref?: string | null;
  skillRef?: string | null;
  has_validator_pin?: boolean;
  hasValidatorPin?: boolean;
  executor_type?: string;
  executorType?: string;
  // unitDistributed enrichment fields — the wire spelling is camelCase (event_to_json; see
  // UnitDistributedEvent, api-types 0.36.0); the snake_case variants are kept for older relays.
  routingMethod?: string;
  routing_method?: string;
  agreement_pct?: number | null;
  returned?: number | null;
  seated?: number | null;
  dissent?: number | null;
  degradedReason?: string | null;
  degraded_reason?: string | null;
  seatConstraint?: string | null;
  /** `unitDistributed` (wicked-core#461): the evaluator ≠ creator fallback as a field — see
   *  `UnitDistributedEvent.distinctnessFallback`. */
  distinctnessFallback?: 'creator_seat' | 'same_cli_instance' | null;
  /** `gateEvaluated` (wave 6, F-7R2-005): `true` when NOTHING gated the unit — render as UNGATED. */
  ungated?: boolean;
  /** `gateEvaluated` (wave 6): why, when `ungated`. */
  ungatedReason?: string | null;
  /** `gateEvaluated` (wave 6, #449 @ 9e11685): why the deterministic layer is absent / why no judge ran. */
  floorNote?: string | null;
  judgeSkippedReason?: string | null;
  /** `repoChecksEvaluated` (wave 6): the sandbox level, and why the sandbox / check detection failed. */
  sandboxLevel?: string;
  sandboxError?: string | null;
  detectError?: string | null;
  /** `workerToolCallDenied` (wave 6, F-7R2-012): the refused command / the remedy / the unit's role. */
  command?: string;
  remedy?: string;
  role?: string;
  /** `runBaseResolved` (wave 6, F-7R2-013): the run branch the worktree was minted on. */
  runBranch?: string;
  // councilConvened / councilDeliberated / councilVoted (live deliberation) — camelCase
  // per event_to_json
  clis?: string[];
  consensus?: boolean;
  /** councilConvened/Deliberated/Voted: a number; `unitDistributed` (api-types 0.36.0): `number | null`. */
  agreementPct?: number | null;
  votes?: number;
  /** councilDeliberated: the completed ballot number (1-based). */
  round?: number;
  /** councilDeliberated: the approval bar the council must reach, as a percent. */
  neededPct?: number;
  /**
   * councilSeatFailed: the seat's exit code, when it ran far enough to have one.
   *
   * The branch itself arrives on the shared `kind` field — `spawn_failed`, `non_zero_exit`,
   * `timed_out`, `pty_unsupported`, `invocation_empty`, `workdir_unavailable`,
   * `prompt_write_failed`, `wait_failed`, `unreported`. Every seat that does not vote reports
   * one; without it the council's quorum shrinks silently.
   */
  exitCode?: number | null;
  /** councilSeatFailed: bounded capture of what the seat wrote to stderr (≤4 KiB). */
  stderr?: string;
  /** councilSeatFailed: how long the seat burned before failing — separates a spawn error from a timeout. */
  latencyMs?: number;
  /** workerStalled: silent seconds before the stall event fired. */
  stalledSecs?: number;
  /**
   * `workerStalled` / `workerStallEscalated` (DAEMON-SYNTHETIC, crew#287/crew#341): how long the
   * run had been silent on the daemon's CoreEvent relay when the frame fired, ms. Distinguishes
   * the daemon's synthetic `workerStalled` frame (this field) from the engine's PTY-path
   * `workerStalled` event (`stalledSecs` above) — same `type` tag, different producers.
   */
  quietForMs?: number;
  /** `workerStallEscalated` (crew#341): what the watchdog did — `'reassign'` | `'notify'`. */
  action?: string;
  /** `workerStallEscalated`: how the action ended — `'ok'` | `'failed'` | `'exhausted'`. */
  outcome?: string;
  /**
   * `workerStallEscalated`: `true` when a human should look — the action failed, the automatic
   * recovery budget is exhausted, or the configured action is `'notify'` (surface, don't touch).
   * `false` means the platform recovered on its own; the narrator shows it, nobody is paged.
   */
  needsYou?: boolean;
  /** `workerStallEscalated` (action `'reassign'`): automatic reassigns consumed for this run, this one included. */
  escalations?: number;
  /** `workerStallEscalated` (outcome `'failed'`): bounded excerpt of what the recovery call threw. */
  error?: string;
  /** failureTriaged: the triage judge's decision. */
  decision?: string;
  /** failureTriaged: the judge's bounded reasoning. */
  analysis?: string;
  // campaign* frames (DES-CAMPAIGN-001 / TH-9) — camelCase per event_to_json; the exact
  // per-variant shapes are the CampaignEvent union below.
  /** campaign* frames: the campaign id. */
  campaign?: string;
  /** campaignNode* frames: the node id within the campaign. */
  node?: string;
  /** campaignNodeStarted / campaignNodeAwaitingHuman: the node's attempt-keyed Run id. */
  runId?: string;
  // assumptionRecorded (external-transform convention) — camelCase per event_to_json
  /** `assumptionRecorded`: the assumption kind; `councilSeatFailed`: the failure branch;
   *  `evaluatorToolCallDenied` (wicked-core#431, api-types 0.33.0): the ACP `toolCall.kind` — `null`
   *  when the agent sent none. Widened to admit that `null`; every other producer still sends a string. */
  kind?: string | null;
  library?: string;
  transform?: string;
  known?: boolean;
  /** `adviceDelivered` (wicked-core#602, api-types 0.40.0) spells an absent detail `null`, never an
   *  absent key — widened to admit that `null`; every other producer still sends a string. */
  detail?: string | null;
  [k: string]: unknown;
}

/**
 * A frame read back from core's DURABLE per-run event log (`GET /runs/:id/events`):
 * the same tagged object the live stream carries, plus the two fields the log
 * adds when it records one.
 *
 * Same shape as the live frame on purpose — one mapping in core
 * (`CoreEvent::to_json`) serializes both, so an event named here is the event
 * named live, and a bundle assembled after a run cannot describe it in different
 * words than the operator watched it happen in. (FINDING-014)
 */
/**
 * The engine's ORPHAN frame (wicked-core `RunOrphaned`, core#124; named here additively for
 * crew#830). Written to a run's durable event log at actor bootstrap for every session the store
 * still calls `executing` that the new process restored no worker for — the daemon died mid-run.
 * It is a REPORT, not a terminal: the run stays `executing` and resumable (`qe/acceptance.ts` keeps
 * it out of the terminal set on purpose). A trail that ENDS on this frame is a run nobody is
 * running; a live run's trail continues past it.
 *
 * The daemon acts on it at boot: every `executing` run whose trail ends on `runOrphaned` is resumed
 * once through the engine's `resumeRun` (the same path as `POST /runs/:id/resume`) and the resume is
 * recorded in the audit trail as `run.resumed` by the `daemon` actor with
 * `detail: { via: 'boot', status, ord? }` — `via: 'boot'` is what tells it apart from an operator's
 * manual resume (`detail: { status }`, actor = the caller).
 */
export type RunOrphanedFrame = {
  type: 'runOrphaned';
  /** The orphaned run's id. */
  session: string;
  /** The cursor unit's 1-based ord (the cursor position when the units could not be read). */
  ord: number;
  /** The remedy, spelled out: `POST /api/v1/runs/<id>/resume`. */
  detail: string;
};

/**
 * The stall watchdog's DETECTION frame (crew#287; api-types 0.18.0 — previously daemon-local).
 * DAEMON-SYNTHETIC: broadcast straight to `/ws` when a run in `executing` has been silent on the
 * daemon's CoreEvent relay past `SystemSettings.workerStallMinutes` — never re-relayed through
 * the engine, one frame per quiet period, re-armed by any new event for the run. Detection only:
 * the run is not touched. (The engine's PTY-path event shares the `workerStalled` tag but
 * carries `stalledSecs`; this frame carries `quietForMs`.)
 *
 * `type` aliases on purpose, not `interface`s: only anonymous object types satisfy `CoreEvent`'s
 * index signature, which is what lets these frames flow through CoreEvent-typed broadcast seams.
 */
export type WorkerStalledFrame = {
  type: 'workerStalled';
  /** The stalled run's id. */
  session: string;
  /** The current unit ord, when any observed event or the run header named one. */
  ord?: number;
  /** How long the run has been silent when the frame fired, ms. */
  quietForMs: number;
};

/**
 * The stall watchdog's ESCALATION frame (crew#341; api-types 0.18.0). DAEMON-SYNTHETIC, emitted
 * only when escalation is armed (`SystemSettings.workerStallEscalateMinutes` > 0 — ON by default
 * as of perf#4, default 30 minutes; an explicit `0` disarms) and a detected stall stays silent
 * past that threshold. Reports what the watchdog DID and how it ended, one escalation per quiet
 * period:
 *
 * - `action: 'reassign'` — the wedged cursor unit was recycled (engine `reassignUnit`: the stale
 *   turn is superseded, the session closed, the unit re-dispatched; queued operator injects
 *   survive into the fresh turn), routed to a DIFFERENT seat from the run's pool when one is
 *   available (perf#4) and in place otherwise. `outcome: 'ok' | 'failed' | 'exhausted'`.
 * - `action: 'notify'` — surface loudly without touching the run (the fail-loud rung).
 *
 * `needsYou: true` marks the frames a human should act on (failed / exhausted / notify).
 */
export type WorkerStallEscalatedFrame = {
  type: 'workerStallEscalated';
  /** The stalled run's id. */
  session: string;
  /** The cursor unit's ord, when known. */
  ord?: number;
  /** How long the run had been silent when the watchdog escalated, ms. */
  quietForMs: number;
  /** What the watchdog did. */
  action: 'reassign' | 'notify';
  /** How it ended: `ok` (acted / surfaced), `failed` (the recovery call threw), `exhausted`
   *  (the per-run automatic budget was already spent — nothing was attempted). */
  outcome: 'ok' | 'failed' | 'exhausted';
  /** True when a human should look; false = the platform recovered on its own. */
  needsYou: boolean;
  /** action `reassign`: the seat the unit was re-dispatched to, when known. As of perf#4 this
   *  is the failover TARGET — a different seat from the run's pool when one exists, else the
   *  stalled seat recycled in place. */
  cli?: string;
  /** action `reassign` (perf#4, additive): the seat that was stalled and reassigned AWAY from,
   *  when the watchdog knew it. Equal to `cli` on a single-seat in-place recycle. Absent on
   *  frames from daemons predating the field. */
  previousCli?: string;
  /** action `reassign`: automatic reassigns consumed for this run, this one included. */
  escalations?: number;
  /** outcome `failed`: bounded excerpt of what the recovery call threw. */
  error?: string;
  /**
   * Why the watchdog did not do a plain reassign (crew#638 / #581 / #580; additive, absent on older
   * daemons): `tool_unit` — the cursor is the engine's own command, nothing to fail over to;
   * `evaluating` — the worker returned and its gate evaluation is in flight, a reassign would start
   * a second creator; `evaluator_distinct` — every other seat is one evaluator ≠ creator forbids
   * (see `avoided`), so the unit was left for a human; `no_output` (outcome `exhausted`) — the
   * reassigned seat produced nothing past a startup banner; `no_eligible_seat` (crew#833; additive)
   * — every other seat is one this run BENCHED (see `benched`: quota exhausted, signed out — a seat
   * the engine already failed over away from) or one evaluator ≠ creator forbids (see `avoided`),
   * so the unit was left for a human rather than dispatched to a seat known to fail.
   */
  reason?: 'tool_unit' | 'evaluating' | 'evaluator_distinct' | 'no_output' | 'no_eligible_seat';
  /**
   * (api-types 0.147.0, crew#972; additive) `true` when the SILENT-TURN rung acted: the cursor
   * unit's seat had streamed no output at all since its dispatch for `workerSilentTurnMinutes`
   * (default 8), and neither the daemon's process tree nor the seat's container was busy. Absent
   * when the 15/30-minute ladder acted.
   */
  silentTurn?: true;
  /**
   * The seats the failover pick excluded under evaluator ≠ creator (crew#638; additive): a
   * creator cursor avoids the run's evaluator seats, an evaluator cursor the seats that built its
   * work, an `evaluator_distinct`-routed unit the seat it was routed away from. Present on an `ok`
   * reassign that skipped one and on a `reason: 'evaluator_distinct'` notify; absent otherwise.
   */
  avoided?: string[];
  /**
   * The pool seats the failover pick excluded because THIS RUN benched them (crew#833; additive):
   * `AgentSession.benched_seats` keys — a seat the engine failed over away from (quota exhausted,
   * signed out, dead) is never a failover target in the same run. Present on an `ok` reassign that
   * skipped one and on a `reason: 'no_eligible_seat'` notify; absent otherwise.
   */
  benched?: string[];
};

export interface RecordedEvent extends CoreEvent {
  /** Capture time, epoch millis — when core emitted the frame, not when it was read. */
  ts: number;
  /**
   * Monotonic ordering across THIS RUN's whole event trail, so frames sharing a `ts` are still
   * ordered.
   *
   * Not the same `seq` as `CoreEvent`'s, which counts chunks within one terminal's output. This one
   * is required and spans every frame of the run; that one is optional and scoped to a stream. The
   * name is inherited from the wire and narrowed here rather than renamed, because the wire is what
   * `runEvents` returns.
   *
   * Across a daemon RESTART the counter is re-seeded from the trail's highest `seq` + 1, so `seq`
   * stays strictly increasing over the whole trail — but two records of one run may be separated
   * by an engine that lost every in-flight frame in between (api-types 0.38.0; crew#513).
   */
  seq: number;
  /**
   * Stamped `true` on exactly ONE record per restart: the first frame a fresh engine writes for a
   * run whose trail already existed (wicked-core `event_log.rs`; api-types 0.38.0, crew#513). Every
   * other record omits the key — never `false`. A timeline reads it as a "daemon restarted here"
   * boundary: frames the previous process never wrote are not coming, and the run's `ended_at` may
   * be absent for that reason.
   */
  daemonRestarted?: true;
}

/**
 * DES-STUDIO-COCKPIT-001 §3 B-events — the 4 tagged-JSON insight frames, as a discriminated
 * union for consumers that narrow on `type`. Each mirrors a wicked-core `CoreEvent` variant
 * (`event_to_json`, camelCase). They also flow through the permissive {@link CoreEvent} above; the
 * union just gives Phase-B panels exact field types.
 */
export type InsightEvent =
  | UnitDispatchedEvent
  | CliUsageEvent
  | DataUsedEvent
  | GateEvaluatedEvent;

/** §3 B2 — a unit was dispatched (initial + each re-dispatch); `attempt>0` = rework. */
export interface UnitDispatchedEvent {
  type: 'unitDispatched';
  session: string;
  ord: number;
  attempt: number;
  /**
   * The BASE skill directive this dispatch carries (wicked-core#468; additive): the run's
   * role-keyed discipline skill and the `§<role>` section the unit was told to follow. Emitted
   * unconditionally by an engine that has it — `null` when the run declares none; ABSENT on an
   * older engine. The generation it is handed from is the same unit's `skillsSnapshotHanded.gen`
   * (the handoff is where the generation is known truthfully). A run page renders
   * `discipline: <name> §<role> gen N`.
   *
   * `handed` (api-types 0.38.0, additive; wicked-core#479 — typed AHEAD of its producer, which
   * lands in the wave-3 core-ts): `true` when the admitted snapshot holds the base skill and the
   * carrier delivered it (the skill form is not `Unloaded`); `false` when the run only NAMED it.
   * ABSENT ⇒ UNKNOWN (an engine before the field) — render `gen ?`, never "not handed".
   */
  baseSkill?: { name: string; role: 'creator' | 'evaluator' | 'neutral'; handed?: boolean } | null;
}

/** §3 B3 — token/cost burn for one unit run. `costUsd` is `null` when no cost is known. */
export interface CliUsageEvent {
  type: 'cliUsage';
  session: string;
  ord: number;
  attempt: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/**
 * (0.155.0) `/ws` frame (and logged with the run): a working seat's running token TOTAL for one unit attempt, live from
 * its own stream (wicked-core: claude per assistant message, pi per `message_end`, codex per `turn.completed`). Fresh +
 * cache input, as {@link CliUsageEvent} counts it; sent when it changed, at most one per 3 s. `costUsd` only where the
 * seat's stream states one (pi), else `null`. The attempt's `cliUsage` at its end stays the record.
 */
export interface UsageProgressEvent {
  type: 'usageProgress';
  session: string;
  ord: number;
  attempt: number;
  /** Unix ms. */
  at: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/** §3 B4 — the data files a unit's CLI touched. */
export interface DataUsedEvent {
  type: 'dataUsed';
  session: string;
  ord: number;
  files: string[];
}

/**
 * The layer that denied a unit — a stable token (wicked-core `UnitDenial.source`):
 * - `governance` — the unit's own gate; `input_governance` — the tool-call hook / boundary;
 * - `pinned_validator` — the deterministic re-verify; `agent_validator` — the LLM judge;
 *   `evaluator` — the evaluator≠creator second pass;
 * - `worker_failure` — the CLI process failed; `substance` — no reviewable substance;
 *   `deliverables` — declared deliverables missing; `elicitation` — ACP elicitation ended;
 * - `worktree_guard` — a def-driven, agent-executed `executes_code: false` phase changed the
 *   worktree it was reviewing (wicked-core F-036, see {@link EvaluatorMutatedWorktreeEvent}) — or
 *   the guard could not re-verify it (no baseline persisted at dispatch, comparison unverifiable),
 *   which denies fail-closed WITHOUT that event; `reason` names the cause;
 * - `repo_checks` — the repository's own checks failed in the worktree (wicked-core F-039, see
 *   {@link RepoChecksEvaluatedEvent}).
 * - `same_seat_evaluator` (api-types 0.102.0; wicked-core#850 EX-01, core-ts ≥ 0.7.46) — a
 *   review/test unit ran on the seat that built its work, on a run whose contract requires a
 *   distinct evaluator. It escalates as a `dead_seat` gate: reassign the unit to a distinct seat.
 * - `evaluator_error` (api-types 0.102.0; EX-05) — the evaluator≠creator pass errored; `reason`
 *   names the error. Before core-ts 0.7.46 the error was dropped and the gate could approve.
 * - `judge_unavailable` — the gate's judge did not run (every eligible judge seat failed, or, since
 *   core-ts 0.7.46 / EX-02, the run requires a judge and none distinct from the creator existed).
 *   A HOLD: approve = the operator's own judgment (labelled "judged by operator"); once a judge seat
 *   can rule, `rejudge` re-runs the judge (api-types 0.134.0, {@link GateInfo.rejudge}).
 * Open-ended (`string & {}`) so a newer engine's source parses in an older studio.
 */
export type UnitDenialSource =
  | 'governance'
  | 'input_governance'
  | 'pinned_validator'
  | 'agent_validator'
  | 'evaluator'
  | 'worker_failure'
  | 'substance'
  | 'deliverables'
  | 'elicitation'
  | 'worktree_guard'
  | 'repo_checks'
  | 'same_seat_evaluator'
  | 'evaluator_error'
  | 'judge_unavailable'
  /** (api-types 0.231.0, DES-STANDIN-001 §3.8) An independent check has no helper that did not build the work and
   *  nobody consented to stand-ins: answer `use_stand_ins`, approve to retry, or reject. */
  | 'stand_in_needed'
  | (string & {});

/** The MACHINE-READABLE twin of `gateEvaluated.denialReason` (wicked-core `UnitDenial`, camelCase on
 *  the wire): which layer denied, the prose reason, and — when the layer recorded them — the
 *  conformance claim id, the firing rule ids, the refused tool and the unit-phase token. `null`
 *  fields are the engine's `Option::None`, never absent. */
export interface UnitDenial {
  source: UnitDenialSource;
  reason: string;
  claimId: string | null;
  ruleIds: string[];
  deniedTool: string | null;
  phase: string | null;
}

// ── Assurance (api-types 0.102.0; wicked-core#850, codex audit EX-01..EX-05, core-ts ≥ 0.7.46) ──

/** The run's assurance mode. `reduced` only when the launch EXPLICITLY opted in
 *  (`LaunchRunBody.reducedAssurance: true`); it is disclosed on every receipt. */
export type AssuranceMode = 'full' | 'reduced';

/** What a run's contract can require: a workflow's `required_instruments`, else the first two. */
export type AssuranceRequirement = 'distinct_evaluator' | 'judge' | 'qe_acceptance' | (string & {});

/** A receipt's instrument token (`ran[]`, `skipped[].instrument`). */
export type AssuranceInstrument =
  | 'pinned_validator'
  | 'repo_checks'
  | 'judge'
  | 'evaluator_pass'
  | 'distinct_evaluator'
  /** (api-types 0.110.0) The operator judged a gate whose judge could not rule — or (api-types
   *  0.135.0) overrode a failed repo-checks floor (`operatorJudges[].floorOverride`). */
  | 'operator_judge'
  | (string & {});

/**
 * (api-types 0.110.0, operator ruling 2026-10-11) "Judged by operator": the operator's explicit
 * approve at a `judge_unavailable` gate (no eligible judge, or a judge that gave no verdict). `by` is
 * the actor the gate API recorded (the operator, or the agent acting for them); never automatic.
 */
export interface OperatorJudgment {
  by: string;
  /** Unix millis. */
  at: number;
  /** The operator's note; on a floor override, the written rationale (never empty). */
  note: string | null;
  /** Why the judge could not rule (the gate's denial reason) — or, on a floor override, why the
   *  floor denied. */
  reason: string | null;
  /** (api-types 0.135.0) Set when this judgment OVERRODE a failed repo-checks floor
   *  ({@link GateDecision.action} `'operator_judgment'`); ABSENT on a judge-unavailable judgment
   *  and on an older engine. */
  floorOverride?: FloorOverride;
}

/**
 * (api-types 0.135.0, operator ruling 2026-10-21) The failed floor result an operator's judgment
 * overrode. It answers the repo-checks floor only: every other layer of the gate still denies, and
 * QE acceptance is untouched.
 */
export interface FloorOverride {
  /** The floor layer that denied: `repo_checks` | `repo_checks_timeout`. */
  layer: string;
  /** The floor result overridden — `<run>:unit-<ord>:attempt-<n>:<layer>`, the unit's
   *  `repoChecksEvaluated` frame for that attempt (or the carried result it stood on). */
  resultId: string;
  ord: number;
  attempt: number;
  /** The tree the overridden checks ran on, when the report names it. */
  tree: string | null;
  /** `floor overridden by operator` — the line to show as-is. */
  label: string;
}

/**
 * (api-types 0.121.0, wicked-core judge fallback, operator ruling 2026-10-14) A judge seated IN PLACE
 * of the run's preferred judge: every preferred judge seat was benched for the run (codex's worktree
 * bench, a sign-in refusal) or failed as a seat while judging, so a fallback seat (Claude Code, then
 * Antigravity) distinct from every party to the work (creator, authors, evaluator, validator author,
 * team) judged instead. With no such seat the gate still holds (`judge_unavailable`).
 */
export interface JudgeFallback {
  /** The seat that judged. */
  seat: string;
  /** The preferred judge seats it stood in for, in rotation order. */
  preferred: string[];
  /** Why they could not judge, in the engine's words (`codex benched: …` / `copilot unavailable: …`). */
  reason: string;
  /** The disclosure line to show as-is: `judge: agy (fallback; codex benched: …)`. */
  label: string;
}

/** Why an instrument is absent from a receipt. */
export type AssuranceSkipReason =
  | 'reduced_assurance'
  /** (api-types 0.231.0, DES-STANDIN-001 §5.1) A stand-in did it: never an independent check. `detail` is the
   *  run's `standInLabel`. */
  | 'stand_in'
  | 'no_distinct_seat'
  | 'no_boundary'
  | 'error'
  | 'not_applicable'
  | (string & {});

/**
 * The run's assurance CONTRACT, persisted by the engine on the session (`AgentSession.assurance`)
 * and carried on `sessionStarted.assurance`. `required` is what the workflow requires BEFORE any
 * waiver; `reduced` waives exactly `distinct_evaluator` and `judge`, never `qe_acceptance`. A
 * session persisted before core-ts 0.7.46 reads back `full` with the default requirements.
 */
export interface RunAssurance {
  mode: AssuranceMode;
  required: AssuranceRequirement[];
  /** (api-types 0.106.0; wicked-core-ts >= 0.7.49) The run's QE acceptance decision, present
   *  exactly when `required` holds `qe_acceptance`. ABSENT on an older engine (then a required
   *  `qe_acceptance` is enforced). */
  qe?: QeAcceptanceDecision;
  /** (api-types 0.135.0) Every failed floor the operator overrode on this run ("floor overridden
   *  by operator"), each with who, when and the rationale; ABSENT when none or on an older engine. */
  floorOverrides?: OperatorJudgment[];
  /** (api-types 0.231.0, DES-STANDIN-001 §3.8) The launch was stand-in-aware (crew sent the choice). ABSENT = false:
   *  today's path, reduced assurance included. */
  standInAware?: boolean;
  /** (api-types 0.231.0, §3.8) Seats that authored the work under review: never a real reviewer of it. */
  parties?: string[];
  /** (api-types 0.231.0, §3.8) A person's consent to stand-ins, from the launch or a mid-run grant. */
  standIn?: StandInConsent;
  /** (api-types 0.231.0, §3.3) Every stand-in the run seated, in order. */
  standIns?: StandInBinding[];
  /** (api-types 0.231.0, §5.1) PRESENT (empty) on a stand-in-aware run: its receipts are canonical (`roles`). */
  roles?: RoleRecord[];
  /** (api-types 0.231.0, §3.7) The run's stand-in label in words, once a stand-in was seated. */
  standInLabel?: string;
}

/** (api-types 0.231.0, DES-STANDIN-001 §3.1) An independent role: one a helper that built the work must not fill. */
export type IndependentRole =
  | 'evaluator'
  | 'judge'
  | 'rule_judge'
  | 'qe_reviewer'
  | 'council'
  | 'rule_council'
  | 'monitor'
  | 'party_excluded'
  | (string & {});

/** (api-types 0.231.0, §5.1) A decision's independence: `stand_in` when every role was stood in, `mixed` when a
 *  stand-in took part beside a real helper. A stand-in is never independent. */
export type Independence = 'independent' | 'stand_in' | 'mixed' | (string & {});

/** (api-types 0.231.0, §3.8) A person's consent to stand-ins. `by` and `at` are the daemon's, never a body's. */
export interface StandInConsent {
  scope: 'job' | 'always' | (string & {});
  by: string;
  at: number;
  via: 'proposal' | 'launch' | 'setting' | 'schedule' | 'grant' | (string & {});
}

/** (api-types 0.231.0, §3.7) Why a role was stood in, as data (`kind`); the words are `StandIn.reason`. */
export type StandInReason =
  | { kind: 'only_one_helper'; cli: string }
  | { kind: 'all_parties'; seats: string[] }
  | { kind: 'helpers_short'; signed_in: number; need: number; have: number }
  | { kind: 'lost_mid_run'; seat: string; cause: string }
  | { kind: 'shares_provider'; seat: string; provider: string }
  | { kind: string & {}; [k: string]: unknown };

/** (api-types 0.231.0, §3.3) One stand-in the engine seated: a fresh session of `base` (`claude~1` runs on
 *  `claude`'s sign-in) for one role. */
export interface StandInBinding {
  key: string;
  base: string;
  role: IndependentRole;
  slot: number;
  model: string | null;
  builderModel: string | null;
  lens: string | null;
  ord: number | null;
  attempt: number | null;
  subject: string | null;
  evidence: string | null;
  invocation: string;
  reason: StandInReason;
  /** `seated` | `answered` | `failed`. */
  state: 'seated' | 'answered' | 'failed' | (string & {});
  display: string | null;
  /** (api-types 0.235.0, wicked-core#2015, crew#1966) A reservation its asker let go before anything ran on it: always
   *  with `state: 'failed'`, its key stays taken. It took no part, so crew's delivery text leaves it out. Absent on the
   *  wire unless set. */
  abandoned?: true;
}

/** (api-types 0.231.0, §5.1) A stand-in's stamp on a role record. */
export interface StandIn {
  cli: string;
  base: string;
  model: string | null;
  builderModel: string | null;
  lens: string | null;
  /** Why, in words ("only Claude Code was signed in"). */
  reason: string;
  /** The whole stamp in words ("Claude Code stood in for the judge, using …: only Claude Code was signed in"). */
  label: string;
}

/** (api-types 0.231.0, §5.1) Who filled one independent role at one decision. Only `answered` records satisfy a
 *  check; every stand-in that took part counts for `independence`. */
export interface RoleRecord {
  role: IndependentRole;
  filled: 'real' | 'stand_in' | 'none' | (string & {});
  state: 'answered' | 'failed' | 'seated' | (string & {});
  seat: string | null;
  standIn: StandIn | null;
  ord: number | null;
  attempt: number | null;
  subject: string | null;
}

/** (api-types 0.231.0, §3.9) One independent role the job may need, as the engine's preflight counted it on the
 *  shape the launch would take. */
export interface IndependencePreflightRole {
  role: IndependentRole;
  needed: number;
  /** The real helpers that can fill it, in admission order. */
  real: string[];
  shortBy: number;
  /** A signed-in helper could fill it as a stand-in. */
  canStandIn: boolean;
  standInFrom: { cli: string; models: (string | null)[] } | null;
  /** Needed only if the run calls for it (a dispute, a rule disputed, a team band). */
  conditional: boolean;
  why: string | null;
}

/** (api-types 0.231.0, §3.9; wicked-core-ts `Core.independencePreflight`) Which independent roles a launch needs
 *  and how many real helpers can fill each, read before anything is created. */
export interface IndependencePreflight {
  short: boolean;
  primary: string | null;
  roles: IndependencePreflightRole[];
  /** The first short role's reason in words; `null` when not short. */
  reason: string | null;
  reasonData: StandInReason | null;
  signedIn: string[];
  benched: Array<{ seat: string; reason: string; detail?: string | null; [k: string]: unknown }>;
  /** Diagnostic (today's judge coverage per author). */
  judges: unknown[];
  diversity: {
    providers: number;
    needed: number;
    neededWithFailover: number;
    sharing: Array<{ seats: string[]; provider: string }>;
    outsideHelper: string | null;
    note: string | null;
  };
}

/** (api-types 0.231.0, §4, §5.2) `409 stand_in_choice`: the roster is short and nobody consented. Nothing was
 *  created. Re-send the SAME request merged with `retryWith` for this job; `always` is the `standInReview` setting
 *  (`PUT /settings`, human only) and then the same request again. */
export interface StandInChoiceRefusal {
  code: 'stand_in_choice';
  error: string;
  preflight: IndependencePreflight;
  choices: Array<{ id: 'job' | 'always' | 'sign_in' | 'cancel'; label: string }>;
  retryWith: { standIns: true };
}

/** (api-types 0.231.0, §2.5, §4) `409 no_usable_helper`: no signed-in helper can fill a role, even as a stand-in.
 *  Nothing was created. */
export interface NoUsableHelperRefusal {
  code: 'no_usable_helper';
  error: string;
  preflight: IndependencePreflight;
}

/** (api-types 0.135.0) The label an overridden floor carries on the run, the gate and the delivery. */
export type FloorOverrideLabel = 'floor overridden by operator';

/** (api-types 0.106.0) `QeAcceptanceDecision.status`. */
export type QeAcceptanceStatus = 'required' | 'waived' | 'skipped' | (string & {});

/**
 * (api-types 0.106.0; wicked-core-ts >= 0.7.49; QE-IN-APP-WORKFLOWS) A run's QE acceptance
 * decision, on `RunAssurance.qe` and every receipt. `basis: 'plan'` is the launch's provisional
 * `required` (a plan has no diff); `'operator'` is an explicit skip (with its reason) or force;
 * `'diff'` is the binding decision the run's QE unit made from the run's diff — `waived` only when
 * every scoring dimension is in its lowest band (`score <= threshold`, no complexity or novelty).
 * A creator after a waiver revokes it. `reason` is what a plan, gate or delivery shows.
 */
export interface QeAcceptanceDecision {
  status: QeAcceptanceStatus;
  basis: 'plan' | 'operator' | 'diff' | (string & {});
  score: number | null;
  threshold: number;
  reason: string;
  /** The score's own lines, one per term, when it was scored. */
  reasons: string[];
  ord: number | null;
  tree: string | null;
}

/** One instrument a receipt did NOT run, and why. */
export interface AssuranceSkip {
  instrument: AssuranceInstrument;
  reason: AssuranceSkipReason;
  /** The engine's own words when it has them (the judge-skip reason, the floor note); else `null`. */
  detail: string | null;
}

/**
 * What assured ONE decision: the run's contract, the instruments that RAN and the ones that did
 * not (and why), who made, evaluated and judged the work, the tree it was decided on, the attempt.
 * On `gateEvaluated.assurance` (one unit's gate, persisted as `WorkUnit.assurance`) and
 * `deliverLiftEvaluated.assurance` (every gate of the run aggregated, stamped with the delivered
 * tree). A receipt claims only what ran: a pinned validator that timed out is a skip, checks count
 * as ran only when some executed, a judge only when a seat answered. `null` fields are the
 * engine's `None`, never absent.
 */
export interface AssuranceReceipt {
  mode: AssuranceMode;
  required: AssuranceRequirement[];
  ran: AssuranceInstrument[];
  skipped: AssuranceSkip[];
  creator: string | null;
  evaluator: string | null;
  judge: string | null;
  tree: string | null;
  attempt: number;
  /** (api-types 0.106.0) The run's QE acceptance decision when the receipt was cut; ABSENT when the
   *  run does not require QE acceptance (or on an older engine). A waived or skipped one is also a
   *  `skipped[]` entry (reason `qe_waived_by_score` | `qe_skipped_by_operator`). */
  qe?: QeAcceptanceDecision;
  /** (api-types 0.109.0, core#888) The councils this decision's disputes convened, each with WHO
   *  decided (`seats`) and the draw's `seed`. ABSENT when none was convened (the routine case) or on
   *  an older engine. A delivery receipt lists every council of the run. */
  councils?: TeamDispute[];
  /** (api-types 0.110.0) Every gate the operator judged ("judged by operator"); ABSENT when none or on
   *  an older engine. A unit receipt carries its own; a delivery receipt lists the run's. */
  operatorJudges?: OperatorJudgment[];
  /** (api-types 0.121.0) Every judge seated as a FALLBACK for a benched or unavailable preferred judge;
   *  ABSENT when every judge was the run's own (the routine case) or on an older engine. A unit
   *  receipt carries at most one; a delivery receipt lists the run's. */
  judgeFallbacks?: JudgeFallback[];
  /** (api-types 0.190.0, DES-RULE-CHECK-001 S2) Every steering rule in force and its verdict at this
   *  gate (the review step's rule check), or, on a delivery receipt, the worst row per rule across
   *  the run's gates. ABSENT when no rule check ran (not a review gate, no rule store, no change, an
   *  older engine). Deny-dominates: a `broken` row denied the gate, an `unchecked`, `waived` or
   *  (api-types 0.193.0) `disputed` row held it. A row with `blocking: false` (a process rule) did
   *  neither. */
  rules?: RuleVerdict[];
  /** (api-types 0.231.0, DES-STANDIN-001 §5.1) Who filled each independent role, real or stand-in. PRESENT on a
   *  stand-in-aware run's receipts (empty when no role was due); ABSENT on every other run, which reads the legacy
   *  fields. Once any stand-in took part, the legacy fields never claim an independent check (`ran` holds neither
   *  `distinct_evaluator` nor `judge`, `evaluator` and `judge` are null, the skips say `stand_in`). */
  roles?: RoleRecord[];
  /** (api-types 0.231.0) `independent` | `stand_in` | `mixed`; ABSENT when no seat-bound role was recorded. */
  independence?: Independence;
  /** (api-types 0.231.0) The run's stand-in label, when a stand-in took part in this decision. */
  standInLabel?: string;
}

/** (api-types 0.190.0) A steering rule's verdict: `kept` · `broken` · `n_a` (not applicable) ·
 *  `unchecked` (no judge ruled; holds the gate) · `skipped` (the operator skipped it, with a reason;
 *  a confirmed waiver reads `waived by instruction (…), confirmed by <who>: <reason>`) · `waived`
 *  (the person's own instruction conflicts with the rule: holds the gate until the person confirms
 *  it with a reason through `skip_rules`; never kept, never skipped silently) · `deferred` (api-types
 *  0.191.0: the rule's subject only exists at delivery, by recorded fact: obligations
 *  `evidence:delivery` or `applies_to` naming only the deliver step; it does not hold review or QE,
 *  and the deliver step's receipt carries its verdict on the pull request's text) · `disputed`
 *  (api-types 0.193.0, DES-RULE-CHECK-001 rev 2, wicked-core-ts ≥ 0.15.30: the rule judge and the
 *  reviewer disagreed on it, exactly one saying broken, and no council ruling settled it; `council`
 *  says why. It HOLDS the gate like `unchecked`, never passes it: the person re-checks it
 *  (`retry_rules`), confirms or skips it with a reason (`skip_rules`), or sends the work back). A
 *  reader that does not know a status treats it as `unchecked` (it holds). */
export type RuleVerdictStatus = 'kept' | 'broken' | 'n_a' | 'unchecked' | 'skipped' | 'waived' | 'deferred' | 'disputed';
/** How it was reached: `fact` (a recorded fact ruled it out) · `judge` (a seat distinct from the
 *  creators ruled) · `machine` (an engine check, e.g. `check:test-fails-on-base`) · `cache` (an
 *  earlier verdict on the same rule and evidence; {@link RuleVerdict.origin} says who reached it) ·
 *  `operator` (skipped) · `council` (api-types 0.193.0: a council settled a dispute on it, or could
 *  not: `disputed`) · `none` (unchecked). */
export type RuleVerdictHow = 'fact' | 'judge' | 'machine' | 'cache' | 'operator' | 'council' | 'none';
/** (api-types 0.193.0) Who reached a row's verdict, kept when the row is reused from the cache (where
 *  `how` becomes `cache`): a cached `machine` or `council` row is still a fact or a settled ruling. */
export type RuleVerdictOrigin = 'fact' | 'judge' | 'machine' | 'council' | 'operator';

/** (api-types 0.190.0) One steering rule's row on an assurance receipt. */
export interface RuleVerdict {
  ruleId: string;
  status: RuleVerdictStatus;
  how: RuleVerdictHow;
  /** Why, in words: the fact, the cite, the skip's reason (`skipped by <who>: <reason>`), or why nobody ruled. */
  reason: string;
  /** The evidence the judge or the machine check cited, when one ruled. */
  cite?: string;
  /** The seat that ruled (on a `cache` row, the seat that ruled first). */
  judge?: string;
  /** SHA-256 of the rule's judged content (statement, criteria, obligations, facets). */
  ruleKey: string;
  /** SHA-256 of the evidence the verdict read; absent on a `fact` row. */
  evidenceKey?: string;
  /** (api-types 0.193.0) Who reached the verdict, through the cache. ABSENT on a row recorded before it
   *  existed (or by an older engine). */
  origin?: RuleVerdictOrigin;
  /** (api-types 0.193.0) Every identity the judge that ruled it may execute, recorded when it ruled: a
   *  council never seats it. ABSENT when none was recorded. */
  judgeIds?: string[];
  /** (api-types 0.193.0) Whether the judge saw the whole evidence (its diff was not cut). Only a whole
   *  reading goes to a council. ABSENT when no judge read evidence. */
  evidenceComplete?: boolean;
  /** (api-types 0.193.0) On a process rule: whose conduct it is about (`reviewer`, `engine`, `person`).
   *  ABSENT on a rule about the work. */
  party?: string;
  /** (api-types 0.193.0) `false` on a process rule: reported, never a deny or a hold, and left out of
   *  the gate's "N rules checked" counts. ABSENT = it blocks like any rule. */
  blocking?: boolean;
  /** (api-types 0.193.0) The reviewer's own reading of the rule (its `RULE <id>:` line), when it wrote
   *  one. */
  reviewer?: RulePosition;
  /** (api-types 0.193.0) The council a dispute on this rule went to: its ruling (`status` is it, with
   *  `how: 'council'` or `cache`), or why there is none (`status: 'disputed'`). */
  council?: RuleCouncilRecord;
  /** (crew#1455, core-ts 0.15.34) `true` on a `broken` row of a rule the person may waive with a written
   *  reason (severity `warn` or `info`, not a process rule): the gate's `skip_rules` takes it. A broken
   *  `error` or `critical` rule is reworked instead. ABSENT on every other row, and from an older engine;
   *  never `false` or `null`. */
  waivable?: true;
}

/** (api-types 0.193.0) One side's reading of a rule in a dispute. */
export interface RulePosition {
  /** `rule_judge` (the engine's rule judge) or `reviewer` (the review seat). */
  by: 'rule_judge' | 'reviewer' | (string & {});
  /** The seat that read it. */
  seat: string;
  /** Its reading (`kept`, `broken`, `n_a` or `deferred`). */
  status: RuleVerdictStatus;
  /** Its evidence, as it wrote it (bounded). */
  cite: string;
  /** Every identity that seat may have executed when it read the rule (kept out of a later council).
   *  ABSENT when none was recorded. */
  ids?: string[];
}

/** (api-types 0.193.0) One council seat's vote on a disputed rule, and whether it passed the vote bars
 *  (a kept vote names a changed file; a not-applicable vote quotes the rule's own scope). */
export interface RuleCouncilVote {
  seat: string;
  /** The position it named. ABSENT: it named none. */
  status?: RuleVerdictStatus;
  /** Whether it counted toward the ruling. */
  counted: boolean;
  /** Why it was not counted. ABSENT on a counted vote. */
  whyNot?: string;
}

/** (api-types 0.193.0, DES-RULE-CHECK-001 rev 2 A.5) The council a disputed rule went to, on its row.
 *  Three seats distinct from the creators, the rule judge and the reviewer; a ruling stands only on
 *  a strict majority of the counted votes (a final 2-1 stands). */
export interface RuleCouncilRecord {
  /** The council task. EMPTY when none was convened (too few seats, an identity that could not be
   *  established, incomplete evidence, a cap). */
  taskId: string;
  /** The rule judge's reading and the reviewer's. */
  positions: RulePosition[];
  /** The ruling, when the counted votes reached one (`broken`, `kept`, `n_a`, or `waived` when a
   *  kept vote rested on the person's instruction). ABSENT: no ruling, so the row is `disputed`. */
  ruling?: RuleVerdictStatus;
  /** Every seat's vote, in seat order. */
  votes: RuleCouncilVote[];
  /** Seats drawn. */
  seated: number;
  /** Seats that answered. */
  returned: number;
  /** The final ballot's agreement, 0–100. */
  agreementPct: number;
  consensus: boolean;
  /** The seat draw's seed (53 bits, exact in JavaScript). */
  seed: number;
  /** The seats the draw could take. */
  eligible: string[];
  /** Where the ballots ran. ABSENT when none ran. */
  ballotsIn?: string;
  /** Why there is no ruling: `no_quorum`, `timeout`, `seats_benched`, `cap`, `error`,
   *  `incomplete_evidence` or `identity_unknown`, then the detail. ABSENT on a ruling. */
  reason?: string;
  /** (crew#1658, core crew#972) Set when ONE arbiter sat in place of a council, because no three seats
   *  distinct from every party could: the seat and its footing, in words (`claude (distinct from every
   *  party)`). It says who sat, not that the dispute was settled: an arbiter's vote that did not count leaves
   *  no `ruling` (the row stays `disputed`). ABSENT unless an arbiter sat and voted, and from an older
   *  engine; never `null`. */
  arbiter?: string;
}

/** (api-types 0.190.0) One skip in a `skip_rules` gate answer. */
export interface RuleSkipAnswer {
  /** The id of a rule the gate holds: `unchecked`, `waived` or (api-types 0.193.0) `disputed`. */
  id: string;
  /** The person's written reason (labelled on the run, the gate and the delivery). */
  reason: string;
}

/**
 * (crew ≥ 0.9.0, EX-03) The QE acceptance check a delivery ran: present when the run's contract
 * requires `qe_acceptance`. `satisfied` only on a PASS ATTRIBUTED to this run — a FAIL, any
 * non-PASS verdict, no verdict, an unattributed verdict or an unreadable ledger refuses delivery.
 */
export interface QeAcceptanceCheck {
  /** (api-types 0.106.0) `required` — the ledger was read and `satisfied` is its PASS; `waived` —
   *  the run's score waived it (`reason` names the score); `skipped` — the operator skipped it at
   *  launch (`reason` names the reason). A waived or skipped check is `satisfied` with no verdict.
   *  ABSENT on an older daemon (read as `required`). */
  status?: QeAcceptanceStatus;
  satisfied: boolean;
  /** The gate's own words (`GET /runs/:id/acceptance` → `gate.reason`). */
  reason: string;
  /** The deciding verdict's id and reviewer, when one was attributed; `null` otherwise. */
  verdictId: string | null;
  reviewer: string | null;
}

/**
 * (crew ≥ 0.9.0) What assured a DELIVERY. `receipt` is the run's aggregate: the engine's
 * `deliverLiftEvaluated.assurance` for an in-run deliver, or — for a post-hoc delivery, which no
 * engine lift preceded — crew's union of the units' persisted receipts with `tree` set to the
 * delivered tree. `verified: false` (EX-04) is a post-hoc / recovery delivery: nothing re-verified
 * the tree it pushed, and `treeBefore` (the run's work as it stood) and `treeAfter` (what was
 * delivered, after the rebase) say whether the lift moved it. The PR body carries the same label.
 */
export interface DeliveryAssurance {
  verified: boolean;
  via: 'deliver_lift' | 'post_hoc';
  receipt: AssuranceReceipt | null;
  treeBefore: string | null;
  treeAfter: string | null;
  /** `null` when the run's contract does not require `qe_acceptance`. */
  qeAcceptance: QeAcceptanceCheck | null;
}

/**
 * (crew ≥ 0.9.0, EX-03) The 409 body of a delivery the QE acceptance requirement refused: an
 * APPROVE of the deliver gate (`POST /runs/:id/gate`, or a gated `POST /runs/:id/resume`) or a
 * post-hoc `POST /runs/:id/deliver`. Nothing was pushed; a deliver gate stays open. Record an
 * attributed PASS (garden's qe `accept`), then approve again.
 */
export interface QeAcceptanceRefusal {
  code: 'qe_acceptance_required';
  error: string;
  acceptance: QeAcceptanceCheck;
  assurance: AssuranceReceipt | null;
}

/**
 * A launch whose seats have no independent judge (api-types 0.217.0). `single_cli_roster` means
 * every work seat (neither benched nor ballot-only) invokes one CLI binary, the engine's judge
 * identity: no other seat can evaluate its work and no other CLI identity can judge it.
 * `no_independent_judge` means another uncovered pool: the engine's coverage answer names
 * seats using the same CLI, seats that cannot work on this run, and seats seen calling the same
 * provider. The run starts under full assurance: the engine refuses a review on its builder's
 * seat (`dead_seat`) and holds a gate without a judge (`judge_unavailable`), so work that needs
 * review or judging waits for a distinct seat. A client shows `message` and lets the person
 * sign in another CLI or relaunch with `retryWith`
 * merged into the launch body to allow self-evaluation, disclosed on every receipt; crew never
 * applies the opt-in itself.
 */
export interface LaunchAssuranceNotice {
  /** One CLI identity across work seats, or another lack of independent judges. */
  code: 'single_cli_roster' | 'no_independent_judge';
  /** The engine's full-assurance limits and the person's ways to proceed. */
  message: string;
  /** The seats that can author work. */
  seats: string[];
  /** An explicit reduced-assurance opt-in for a new launch linked to this run. */
  retryWith: { retryOf: string; reducedAssurance: true };
}

/** §3 B1 — the gate's decision depth, emitted alongside `gateDecided`. `denial` is the structured
 *  twin of `denialReason`: `null` when the gate approved, else the winning layer (deny-dominates) —
 *  `worktree_guard` and `repo_checks` are the two wicked-core F-036/F-039 layers. `judgeCli` /
 *  `judgeDistinct` (wicked-core#431 / F-3R2-007, api-types 0.33.0) name WHO rendered `agentVerdict`,
 *  so evaluator ≠ creator is auditable from the event stream alone (compare with the unit's
 *  `unitDistributed.cli`). Both keys are ALWAYS present: `null` when no judge ran (`agentVerdict`
 *  is `null` too) and on the bus-mediated evaluator path, where the seat is not reported back. */
export interface GateEvaluatedEvent {
  type: 'gateEvaluated';
  session: string;
  ord: number;
  criterion: string | null;
  hasDeterministicFloor: boolean;
  deterministicPass: boolean;
  agentVerdict: string | null;
  agentReasoning: string | null;
  evaluatorPass: boolean | null;
  /** Policy ids the evaluator≠creator pass applied (empty = vacuous default-allow, FINDING-025). */
  evaluatorPolicies: string[];
  denialReason: string | null;
  denial: UnitDenial | null;
  combined: boolean;
  /** The council seat key the layer-2 judge ran under (`codex`, `pi`, …) — WHO rendered
   *  `agentVerdict`. `null` when no judge ran, and on the bus-mediated path. */
  judgeCli: string | null;
  /** Whether that judge seat was IDENTITY-DISTINCT from the work's author: `true` for the rotation
   *  pick, `false` when the judge fell back to the single default runner (prompt-only independence).
   *  `null` when no judge ran or the seat is unknown. */
  judgeDistinct: boolean | null;
  /**
   * Wave 6 (F-7R2-005, api-types 0.36.0): `true` when NOTHING gated this unit — no deterministic
   * floor (no pinned validator, and the repo-checks floor did not apply), no agent judge, and an
   * EMPTY evaluator-policy selection — the exact default-allow shape run b86c14c1 passed seven times.
   * A consumer MUST render it as UNGATED, never as "pass", and a narrator must never say "checks
   * ran" without a `repoChecksEvaluated` for the same unit. Absent on an engine predating wave 6
   * (read `=== true`); `false` on a gated unit.
   */
  ungated?: boolean;
  /** WHY, when `ungated` — each absent layer and its cause (`"no judge: no eligible judge seat
   *  distinct from creator \`claude\` (roster: claude; benched: codex (signed out))"`). `null` when
   *  gated; absent on an older engine. */
  ungatedReason?: string | null;
  /** Wave 6 (wicked-core#449 @ 9e11685, api-types 0.36.0): WHY the deterministic layer is absent —
   *  set whenever `hasDeterministicFloor` is `false` on an agent unit, judge or not (`"no pinned
   *  validator; the repo-checks floor did not apply: the tree was not changed"`). `null` when a
   *  floor ran; absent on an older engine. */
  floorNote?: string | null;
  /** Wave 6: WHY no judge was convened for a unit that WANTED one (its tree changed and no pinned
   *  validator gated it) — `"no eligible judge seat distinct from creator \`claude\` (roster: …;
   *  benched: …)"`. `null` when a judge ran or none was wanted; absent on an older engine. */
  judgeSkippedReason?: string | null;
  /**
   * The evaluator's own `VERDICT:` token (api-types 0.38.0, additive; DES-L1 PR-1A, wicked-core-ts
   * ≥ 0.7.27): after trimming leading decoration, the LAST line whose first token is `VERDICT`
   * decides — `"PASS"`, `"FAIL"`, or whatever token the seat wrote (`"CONDITIONAL"` is not PASS).
   * Parsed for an Evaluator-role agent unit only; `null` for creator / neutral / tool units and
   * when no such line exists (then `denial.source` is `evaluator_verdict` and the gate escalates
   * `verdict_not_pass`). ABSENT on an engine before the field — a reader treats absent as "not
   * parsed", never as PASS.
   */
  evaluatorVerdict?: string | null;
  /** (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) What assured this gate — persisted on
   *  the unit as `WorkUnit.assurance`. ABSENT on an older engine. */
  assurance?: AssuranceReceipt;
}

/** Foundation wave: session started with enriched context. */
export interface SessionStartedEvent {
  type: 'sessionStarted';
  session: string;
  problem: string;
  workflow_id: string | null;
  cli_count: number;
  governed: boolean;
  entity_mode: 'shared' | 'isolated';
  /** (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) The run's assurance contract. ABSENT
   *  on an older engine. */
  assurance?: RunAssurance;
}

// ── P1 observability events ─────────────────────────────────────────────────

/** P1 — a worker failure halted this unit; `detail` is a bounded excerpt of raw output. */
export interface StepFailedEvent {
  type: 'stepFailed';
  session: string;
  ord: number;
  attempt: number;
  detail: string;
  failureKind: string;
}

/** P1 — the engine restarted and is re-dispatching this unit; `attempt` is the NEW attempt number. */
export interface CrashRecoveryRedriveEvent {
  type: 'crashRecoveryRedrive';
  session: string;
  ord: number;
  attempt: number;
}

/** P1 — a PTY worker session opened for the run; `terminalId` matches the terminal event stream. */
export interface WorkerSessionStartedEvent {
  type: 'workerSessionStarted';
  session: string;
  terminalId: string;
  cliKey: string;
}

/** P1 — an ACP persistent session opened for a CLI; `acpSessionId` is the protocol session handle. */
export interface AcpSessionStartedEvent {
  type: 'acpSessionStarted';
  session: string;
  cliKey: string;
  acpSessionId: string;
}

/**
 * `acpFallback.fallbackKind` — WHY a unit left the ACP carrier for the wrapped (single-shot) one:
 * - `binary_unavailable` / `session_died` / `auth_required` — the ACP session could not be had; the
 *   run continues single-shot (a FAILURE of the seat's transport or account, counted by seat health);
 * - `governance_requires_wrapped` — a governed unit on a seat whose ACP adapter cannot enforce input
 *   governance is routed to the wrapped carrier by design (crew#276);
 * - `read_only_requires_wrapped` (wicked-core#431 / F-3R2-009, api-types 0.33.0) — an
 *   `executes_code: false` unit (an evaluator, a recon rung, a review) on an ACP seat NOT admitted to
 *   input governance (pi-acp, codex-acp) is routed to the wrapped carrier BEFORE any ACP turn, where
 *   the read-only lever is an argv fact (`--sandbox read-only` / `--exclude-tools edit,write`). No
 *   per-call {@link EvaluatorToolCallDeniedEvent} exists on that route — consumers must not wait for one.
 * The two `*_requires_wrapped` kinds are deliberate routing, not failures — never a seat-health signal.
 * Open-ended (`string & {}`) so a newer engine's kind parses in an older consumer.
 */
export type AcpFallbackKind =
  | 'binary_unavailable'
  | 'session_died'
  | 'auth_required'
  /** Wave 6 (F-7R2-019, api-types 0.36.0): the ACP handshake was REFUSED for authentication — the
   *  seat's account, not its binary (`pi-acp` existed; pi answered 401). The engine benches the seat
   *  for the run and does NOT attempt the single-shot wrapped fallback (it fails the same way). */
  | 'auth_failed'
  /** Wave 6 — the seat reported no credential at all (`unauthenticated`); same bench, same no-retry. */
  | 'unauthenticated'
  | 'governance_requires_wrapped'
  | 'read_only_requires_wrapped'
  | (string & {});

/** P1 — ACP unavailable or failed for a CLI, or the unit was deliberately routed off ACP; the run
 *  continues on the wrapped carrier. `fallbackKind` says which (see {@link AcpFallbackKind}). */
export interface AcpFallbackEvent {
  type: 'acpFallback';
  session: string;
  cliKey: string;
  reason: string;
  fallbackKind: AcpFallbackKind;
}

// ── P2 observability events ─────────────────────────────────────────────────

/**
 * P2 — one prior unit's context contributed to a cross-CLI injection.
 * Mirrors `wicked_core::InjectedContext`: identity + size only, no raw content.
 */
export interface InjectedContextRecord {
  ord: number;
  label: string;
  outputBytes: number;
}

/** P2 — an existing PTY session was reused for a subsequent unit in the same run (EVT-003). */
export interface WorkerSessionReusedEvent {
  type: 'workerSessionReused';
  session: string;
  terminalId: string;
  ord: number;
}

/**
 * P2 — a PTY worker session closed (EVT-004).
 * `reason`: `"run_complete"` (normal end-of-run) | `"error"` (PTY write failure).
 */
export interface WorkerSessionClosedEvent {
  type: 'workerSessionClosed';
  session: string;
  terminalId: string;
  reason: 'run_complete' | 'error';
}

/**
 * P2 — prior cross-CLI unit outputs were injected into a unit's context before dispatch (EVT-007).
 * Carries identity + byte-size only — raw output content is not included.
 */
export interface UnitContextInjectedEvent {
  type: 'unitContextInjected';
  session: string;
  ord: number;
  recipientCli: string;
  priorUnits: InjectedContextRecord[];
}

// ── P2 governance-deep observability events (wicked-core#89) ────────────────

/** P2 — governance hook fired for a tool call; records the per-call allow/deny decision. */
export interface GovernanceHookFiredEvent {
  type: 'governanceHookFired';
  session: string;
  ord: number;
  attempt: number;
  toolName: string;
  /** `allow_with_conditions` (typed from api-types 0.87.0): the engine permits with obligations. */
  decision: 'allow' | 'deny' | 'allow_with_conditions';
  denyingPolicy: string | null;
  /**
   * (TR-W2, wicked-core-ts >= 0.7.35; api-types 0.87.0) EVERY steering rule that fired on this
   * call, whatever the decision — the `warn` class included, which an allow decision used to drop.
   * The watch registry's `risky-call` entry projects the warn-effect ones. Absent on an older engine.
   */
  firedPolicies?: string[];
}

/** P2 — a pinned deterministic validator was attached; confirms the governance floor is armed. */
export interface ValidationPinAttachedEvent {
  type: 'validationPinAttached';
  session: string;
  ord: number;
  pin: string;
  criterion: string;
}

/**
 * P2 — a HumanConfirmIf gate escalated to human review. Since wicked-core#464 every fold DENIAL
 * parks the run here too (followed by `awaitingHuman{gateKind: 'escalation'}`), and `condition`
 * names the CLASS: `evaluator_mutated_worktree` (the worktree guard) · `boundary_deny` (input
 * governance refused a tool call) · `dead_seat` (the seat is unusable — signed out / not installed /
 * benched) · `floor_failed` (a deterministic floor: repo checks, pinned validator, substance,
 * deliverables) · `verdict_not_pass` (the layer-2 judge, a worker failure, or — wicked-core-ts ≥
 * 0.7.27 — the evaluator's own `VERDICT` line), or a def-declared `human_confirm_if` condition
 * (`defGate: true`). `verdictSummary` is the denial reason.
 *
 * The seven additive keys (api-types 0.38.0 — the engine has emitted all eleven fields, twelve JSON
 * keys with `type`, since wicked-core#464; `event.rs::GateEscalated`) carry what a decision arm
 * needs without re-reading the unit. ABSENT on a daemon whose engine predates them; when present
 * they are ALWAYS all present.
 */
export interface GateEscalatedEvent {
  type: 'gateEscalated';
  session: string;
  ord: number;
  condition: string;
  verdictSummary: string;
  /** The attempt whose output — persisted as the unit's REJECTED transcript — this gate reviews. */
  attempt?: number;
  /**
   * The raw denial LAYER token (`gateEvaluated.denial.source`): `worktree_guard` ·
   * `input_governance` · `dead_seat` · `repo_checks` · `repo_checks_timeout` · `pinned_validator`
   * · `substance` · `deliverables` · `agent_validator` · `worker_failure` · `evaluator_verdict`
   * (0.7.27) · `governance` · `same_seat_evaluator` (a `dead_seat` condition: the review ran on its
   * builder's seat — core-ts 0.7.46, EX-01) · `evaluator_error` · `judge_unavailable` (a
   * `judge_unavailable` condition; since core-ts 0.7.46 also a required judge with no distinct
   * seat — EX-02) · `rule_check` (a `rule_broken` condition: a steering rule the review's rule check
   * found broken, api-types 0.190.0; a council's broken ruling too) · `rules_unchecked` (a
   * `rules_unchecked` condition: a rule no judge ruled on, a waiver to confirm, or (api-types 0.193.0)
   * a dispute no council settled, answered by `retry_rules` / `skip_rules`). `""` (EMPTY) = a hook veto whose
   * source identity was folded away
   * (`actor.rs` `boundary_deny` arm with no structured denial) — a reader keys copy on
   * `(condition, denialSource)` and treats `""` beside `boundary_deny` as input governance.
   */
  denialSource?: string;
  /** `true` when the unit's OWN def declared this escalation (`human_confirm_if`); `false` = engine-authored. */
  defGate?: boolean;
  /** The phase produced output text — the precondition of an "accept the captured output" arm. */
  outputCaptured?: boolean;
  /**
   * The worktree guard's restore outcome, mirroring {@link WorktreeRestoredEvent} — meaningful for
   * `evaluator_mutated_worktree` only; `false` / `[]` / `null` for every other class.
   */
  restored?: boolean;
  /** The paths the restore discarded (`git status --porcelain` status + path), as {@link WorktreeRestoredEvent.discarded}. */
  discarded?: { status: string; path: string }[];
  /** The `refs/wicked/suggestions/<run>/<ord>/<attempt>` ref holding the discarded changes; `null` when none. */
  suggestionRef?: string | null;
}

/**
 * F-E2E-039 (api-types 0.38.0; emitted since wicked-core `pipeline.rs` armed it): the containment
 * POSTURE a unit's worker actually ran under, once per dispatch, so a skin can say it instead of
 * implying an OS sandbox that was never armed. `os` — the registry seat record arms an OS write
 * boundary (macOS `sandbox-exec` / Linux `bwrap`); `advisory` — the record arms none, so
 * containment is the worktree guard plus the command-text fences, which a shell can evade.
 * `reason` is the engine's sentence naming the deciding record/flag.
 */
export type SandboxPostureEvent = {
  type: 'sandboxPosture';
  session: string;
  ord: number;
  /** The registry seat key. */
  cli: string;
  posture: 'os' | 'advisory';
  reason: string;
};

/**
 * F-RC1-064 / F-E2E-028 (api-types 0.38.0; emitted since wicked-core#456): a TERMINAL run's
 * worktree was KEPT because it holds uncommitted work the run branch does not carry — named on the
 * wire so a skin can point the operator at the path. Cancel and the terminal reap apply the same
 * rule; the retention window (`WICKED_COMPLETED_WORKTREE_KEEP_DAYS`) then reaps it clean-only. A
 * clean tree is reaped and emits nothing. Session-level (no `ord`). Both new frames are `type`
 * aliases on purpose — see {@link EvaluatorMutatedWorktreeEvent}: an alias satisfies `CoreEvent`'s
 * index signature and relays through the CoreEvent-typed broadcast seams unchanged.
 */
export type WorktreeRetainedEvent = {
  type: 'worktreeRetained';
  session: string;
  /** The kept worktree's absolute path (the engine's; a skin never resolves it). */
  path: string;
  reason: string;
};

/** P2 — a tool-executor command was dispatched (non-agent unit). */
export interface ToolExecutorDispatchedEvent {
  type: 'toolExecutorDispatched';
  session: string;
  ord: number;
  cmd: string[];
  workdir: string | null;
}

/** P2 — governance context was confirmed armed for a unit. */
export interface GovernanceContextArmedEvent {
  type: 'governanceContextArmed';
  session: string;
  ord: number;
  attempt: number;
  path: 'wrapped_cli' | 'acp';
  dbPath: string;
}

/** P2 — a unit the workflow declared GOVERNED ran with its tool calls unchecked, because the CLI it
 *  was routed to has no gate-hook adapter (injection is claude-only). Distinct from a unit that was
 *  never governed at all: both report `governed: false` on unitOutputCaptured, and only this event
 *  separates "not asked for" from "asked for and not applied" (FINDING-063). */
export interface GovernanceUnenforcedEvent {
  type: 'governanceUnenforced';
  session: string;
  ord: number;
  attempt: number;
  cli: string;
  reason: string;
}

/** One path an `executes_code: false` phase changed, with git's one-letter status
 *  (`A`dded, `M`odified, `D`eleted, `T`ype-changed). */
export interface WorktreeChangedPath {
  status: string;
  path: string;
}

/** wicked-core F-036 — an `executes_code: false` phase (an evaluator, a recon rung, a review) CHANGED
 *  the worktree it was working in. Scope: the guard governs a DEF-DRIVEN, AGENT-executed
 *  `executes_code: false` phase (`WorkUnit.worktree_guarded`, derived at plan time); Tool phases —
 *  crew's `deliver-pr` included — and prose-planned runs are not guarded. The engine snapshots the
 *  tree at dispatch and takes the FINAL snapshot after everything the phase owned has run (seat
 *  quiesced — its process group killed, a persistent session closed — judge rendered, repo checks
 *  done), for EVERY seat and carrier regardless of governance adapter. `changed` is EVERY path that
 *  differs, and every one DENIES the unit (its `gateEvaluated.denial.source` is `worktree_guard`):
 *  there are NO exemptions — not documentation, not a declared `required_deliverables` entry, not
 *  tool state (a phase whose deliverable must live in the tree is a code phase; the engine's own
 *  `tmp/` scratch is excluded from the snapshot by construction). `headMoved`: the run branch was
 *  committed/amended/reset. The event is emitted exactly when a MUTATION denies the unit (`changed`
 *  non-empty and/or `headMoved`), so an operator always sees what an evaluator wrote. A
 *  `worktree_guard` denial can also come from the guard's fail-closed paths — no baseline persisted
 *  at dispatch, or the comparison unverifiable — and those carry NO `evaluatorMutatedWorktree`
 *  event: the gate's `denial.reason` names the cause. Evaluator ≠ creator is no longer a promise the
 *  seat keeps; it is a check.
 *
 *  `type` alias on purpose, not `interface`: only anonymous object types satisfy `CoreEvent`'s index
 *  signature, which is what lets the frame flow through CoreEvent-typed broadcast seams. */
export type EvaluatorMutatedWorktreeEvent = {
  type: 'evaluatorMutatedWorktree';
  session: string;
  ord: number;
  attempt: number;
  /** The seat that ran the unit (`assigned_cli`; `''` when unassigned). */
  cli: string;
  /** The workflow phase id (`verify`, `adversarial-review`, …). */
  phase: string;
  beforeTree: string;
  afterTree: string;
  headMoved: boolean;
  changed: WorktreeChangedPath[];
  /** wicked-core#431 / F-3R2-010 (api-types 0.33.0): whether the engine RESTORED the creator's tree
   *  (`beforeTree`) in the worktree right after detecting the mutation — so the retry a human
   *  approves runs against the VERIFIED tree, never against the evaluator's edit. When `true` a
   *  {@link WorktreeRestoredEvent} follows with the discarded paths, the gate's `denialReason` says the
   *  edit was discarded, and the `awaitingHuman` prompt reads "… its edit was discarded and the
   *  creator's verified tree restored. Approve to retry the phase against the restored tree …" (the
   *  pre-0.33.0 prompt was "confirm to retry the phase"; a card that matched the old text must
   *  re-check). `false` = the restore failed or was not attempted — `restoreError` says why — and the
   *  denial keeps the manual `git read-tree` remedy. */
  restored: boolean;
  restoreError: string | null;
};

/** One repository check the engine ran in the run's worktree (wicked-core F-039). */
export interface RepoCheckRun {
  /** `install` | `typecheck` | `lint` | `test` | `cargo-test`. */
  name: string;
  argv: string[];
  /** Provenance an operator can verify: `package.json scripts.test`, `Cargo.toml`, … For the `install`
   *  step the lockfile and WHY it ran: `package-lock.json (node_modules absent)`, `pnpm-lock.yaml (…)`,
   *  `yarn.lock (…)`, `package.json (…, no lockfile)` — and, since wicked-core#431 / #433, `… (forced:
   *  lockfile drift)` when the deliver lift moved a lockfile/manifest between the old base and the
   *  remote tip and the re-verify re-installed (frozen lockfile, `--ignore-scripts`) before the checks. */
  source: string;
  /** The process exit code; `null` when it produced none (timed out / could not spawn). */
  exitCode: number | null;
  timedOut: boolean;
  /** The OS error when the command could not be started (binary not on PATH, …); `null` otherwise
   *  — the key is always present on the wire. */
  spawnError: string | null;
  durationMs: number;
  /** The last 4 KiB of each stream — the evidence, verbatim. */
  stdoutTail: string;
  stderrTail: string;
  /**
   * The baseline-diff floor's evidence (api-types 0.38.0 — the seven keys the engine has emitted
   * since wicked-core#469 / #476). PRESENT ON EVERY CHECK from that engine on: the one producer of
   * this camelCase form, `event.rs::check_run_json`, writes all seven every time — `0` / `null` / `[]`
   * when there is nothing to say (the Rust `Option` → `null` rule; the struct's own
   * `skip_serializing_if` governs the persisted record, not this frame). ABSENT only on an older
   * engine — the `?:` is that one case, so read with `== null`, never `=== undefined`. `boundS` — the
   * EFFECTIVE wall-clock bound the check ran under, seconds (base × host-load factor; a bare number,
   * `0` when unknown); `boundNote` — how it was derived, for the operator (`null` when none).
   */
  boundS?: number;
  boundNote?: string | null;
  /**
   * Failure identifiers streamed off the runner's output (`test a::b ... FAILED`, ` FAIL file >
   * name`, `path: error TS1234: …`) — what the baseline diff compares. `[]` when the runner's format
   * is not one the scanner knows (the diff then compares exit codes).
   */
  failureIds?: string[];
  /**
   * Set when the check FAILED and the same check was run on the base (`base`): `regression` (head
   * failures absent on the base — denies) or `pre_existing_in_sandbox` (equal failure sets — never
   * this change's doing); `floor_env_mismatch` was emitted by engines before wicked-core-ts 0.7.27
   * and is retired. An OPEN string — new tokens may follow; `null` when the check passed,
   * timed out, could not run, or no base comparison was possible (the check then denies as before).
   */
  classification?: string | null;
  /** Head failures that ALSO fail on the base (never this change's doing); `[]` when none. */
  preExisting?: string[];
  /** Head failures ABSENT on the base — the regressions that deny; `[]` when none. */
  regressions?: string[];
  /** The same check run on the run BASE, when the floor ran it; `null` otherwise. */
  base?: RepoCheckBaseRun | null;
}

/**
 * `RepoCheckRun.base` — the same check on the run base (api-types 0.38.0; wicked-core
 * `repo_checks.rs::BaseRun`, serialised by `event.rs::base_run_json`). Typed as an OPEN object this
 * release; the engine writes all four keys every time: `head` (the base commit), `cached` (read back
 * from this run's cache), `run` (a nested check run — `null` when the base could not be run) and
 * `error` (why not: export failed, the base declares no such check, its install failed, the repo
 * opted out — the head check then denies fail-closed; `null` when it ran). The fields are named in
 * the next minor (DES-L2 2C); read them through `unknown` narrowing until then.
 */
export interface RepoCheckBaseRun {
  [k: string]: unknown;
}

/** wicked-core F-039 — the engine ran the repository's OWN checks in the worktree for the def's
 *  code-verifying unit (`verified_evidence` with an `executes_code` creator upstream: `bug/verify`,
 *  `feature/test`, `migration/verify`) and folded them into the gate as a deterministic floor. Fires
 *  once per fold, just before `gateEvaluated` (whose `hasDeterministicFloor`/`criterion` include this
 *  floor). `checks` is what actually ran, in order (`package.json` `typecheck`/`lint`/`test` via the
 *  lockfile's package manager, an `install` first when `node_modules/` is absent; `Cargo.toml` →
 *  `cargo test`); `skipped` names detected checks not run because an earlier one failed. `passed:
 *  false` ⇒ the unit is denied (`denial.source` is `repo_checks`).
 *
 *  The checks are repo-controlled code and run ONLY inside an OS write boundary (macOS
 *  `sandbox-exec` / Linux `bwrap`: writes confined to the worktree, the curated secret directories
 *  unreadable, network open for installs) with an isolated `HOME`, `npm_config_cache`, `CARGO_HOME`,
 *  `CARGO_TARGET_DIR` and `XDG_*` under `<worktree>/tmp/wicked-checks/`, and with a MINIMAL
 *  environment — the daemon's env is cleared and only `PATH`, locale (`LANG`/`LC_*`), `TERM`,
 *  `USER`/`LOGNAME`, `RUSTUP_HOME`, the Windows shell essentials and those isolation overrides
 *  (`CI=1` included) reach a check: no token, API key or `WICKED_*` variable does; installs are always
 *  `--ignore-scripts` (`--no-package-lock` when the repo ships no lockfile). When NO boundary can be
 *  armed (no sandbox tool on the host — Windows) the checks do NOT run and the floor FAILS
 *  (`passed: false`, `checks: []`, the reason on the unit record) — repo-controlled scripts never
 *  run unsandboxed. Detection is fail-closed the same way: a `package.json` that cannot be read or
 *  parsed, or a symlinked manifest/lockfile/`node_modules` (every probe `lstat`s, opens `O_NOFOLLOW`
 *  and `fstat`s the opened descriptor before reading — links are never followed), FAILS the floor.
 *  Only a repo with NO DETECTABLE check is the disclosed vacuous pass (`checks: []`, `passed:
 *  true`): no manifest at all, or a readable `package.json` with no string `typecheck`/`lint`/`test`
 *  script and no `Cargo.toml`. A manifest that cannot be read or trusted still FAILS.
 *  "Done" for a verify phase is now the exit code the engine observed, not the seat's account of
 *  having run the suite.
 *
 *  wicked-core#431 (api-types 0.33.0): the frame ALSO arrives for the DELIVER ord — a Tool unit —
 *  whenever the worktree's tree is NOT the tree the run verified when the deliver phase is about to
 *  push: after a lift onto the remote tip ({@link DeliverLiftEvaluatedEvent} `outcome: 'lifted'`), on
 *  a retry after a failed re-verify, after an operator's by-hand rebase, or for a run that recorded
 *  no verified tree. The engine re-runs the repository's checks on the tree that would ship before
 *  allowing the push (a lockfile that moved with the base forces a frozen `--ignore-scripts` install
 *  first), and the deliver unit's `gateEvaluated` then carries `hasDeterministicFloor: true` with
 *  this floor's `criterion`. `passed: false` there fails the deliver unit closed — nothing is pushed.
 *  `type` alias on purpose — see {@link EvaluatorMutatedWorktreeEvent}. */
export type RepoChecksEvaluatedEvent = {
  type: 'repoChecksEvaluated';
  session: string;
  ord: number;
  attempt: number;
  passed: boolean;
  criterion: string;
  /** The checks that RAN. EMPTY means "0 checks detected" — a consumer must say so, never "checks
   *  ran"; since wave 6 the frame says WHY (`detectError`, `sandboxError`). */
  checks: RepoCheckRun[];
  skipped: string[];
  /** Wave 6 (wicked-core#449 @ 9e11685, api-types 0.36.0): the sandbox level the checks ran under
   *  (`bwrap`, `sandbox-exec`, `none`, …). Absent on an older engine. */
  sandboxLevel?: string;
  /** Wave 6: why the sandbox could not be armed, when it could not (`null` when it was). */
  sandboxError?: string | null;
  /** Wave 6: why check DETECTION failed (an unreadable `package.json`, a manifest with no
   *  `typecheck`/`lint`/`test` script, …) — the reason an empty `checks` is empty; `null` when
   *  detection succeeded. */
  detectError?: string | null;
  /**
   * (wicked-core#469; typed here from api-types 0.87.0) How the floor ended: `passed` | `failed` |
   * `timed_out` | `not_run`. A floor that did not finish, or could not run at all (no write
   * boundary — see `sandboxError`), is never "its checks failed". Absent on an older engine.
   */
  outcome?: string;
  /**
   * (wicked-core#467; typed here from api-types 0.87.0) Whose floor this was: `creator` (the seat
   * handed back output and the engine ran the repo checks on its tree — a failing one is the
   * structural "handed back as finished, its own checks failed", TR-W6) or `verify` (the
   * code-verifying unit's, and the deliver re-check). Absent on an older engine.
   */
  floor?: string;
  /**
   * (wicked-core#467) A creator transcript's "pre-existing failure" claim, judged against the
   * baseline diff: `verdict` is `claim_rejected` | `claim_confirmed` | `unverified`. `null` when no
   * claim was made or the floor was green.
   */
  claim?: { phrase: string; check: string; verdict: string } | null;
  /**
   * (TR-W1b, wicked-core-ts >= 0.7.35) The repo-relative paths the step changed, `git diff-tree
   * --name-status` baseline → floor tree. Absent when the tree did not change; capped at 200 with
   * `changedTruncated: true`.
   */
  changed?: Array<{ status: string; path: string }>;
  changedTruncated?: boolean;
};

// ── wicked-core#431 gate / deliver evidence (F-3R2-013 / -010 / -009; api-types 0.33.0) ──────────

/** wicked-core#431 / F-3R2-010 — the engine PUT THE CREATOR'S TREE BACK after an `executes_code:
 *  false` phase changed it ({@link EvaluatorMutatedWorktreeEvent} with `restored: true`): the run
 *  branch's `HEAD` is back at the baseline commit when the phase had moved it (`head`), the index and
 *  working tree match `tree` (the baseline the actor snapshotted at dispatch), and every path the
 *  phase ADDED is deleted. `discarded` names exactly what the evaluator's edit was — the same list the
 *  mutation event carried as `changed` — so the ledger shows what was thrown away, and `suggestionRef`
 *  says where the discarded edit was pinned so it can be read back. Emitted at the gate fold, AFTER
 *  `evaluatorMutatedWorktree` and BEFORE `gateEvaluated`. `type` alias on purpose — see
 *  {@link EvaluatorMutatedWorktreeEvent}. */
export type WorktreeRestoredEvent = {
  type: 'worktreeRestored';
  session: string;
  ord: number;
  attempt: number;
  /** The seat that ran the unit. */
  cli: string;
  /** The workflow phase id (`verify`, `adversarial-review`, …). */
  phase: string;
  /** The tree id the worktree was restored to (the creator's baseline). */
  tree: string;
  /** The commit `HEAD` was reset to when the phase had moved it; `null` when it had not. */
  head: string | null;
  discarded: WorktreeChangedPath[];
  /** Where the DISCARDED tree was pinned so the edit is never lost (wicked-core#433 review
   *  F-433-008 — the seam wicked-core#432's suggestion lane reads from):
   *  `refs/wicked/suggestions/<run>/<ord>/<attempt>`, a commit whose tree is the mutation event's
   *  `afterTree`. `null` when the pin failed (the discarded content is then only a gc-prunable
   *  dangling tree). */
  suggestionRef: string | null;
};

/**
 * `deliverLiftEvaluated.outcome` — what the engine's pre-push lift onto the remote default branch did:
 * - `unchanged` — the base was already the remote tip; the deliver rebase is a no-op and the tree the
 *   checks verified is the tree that ships;
 * - `lifted` — the remote moved; the run's changes were re-applied onto its tip in the worktree
 *   (`treeBefore` → `treeAfter`) and the repository's own checks were RE-RUN on the lifted tree (a
 *   {@link RepoChecksEvaluatedEvent} for this ord) before the push was allowed;
 * - `conflict` — the lift would conflict in `conflicts`; the worktree was left exactly as verified and
 *   the deliver unit FAILED with a `deliver: LIFT-CONFLICT — …` remedy — nothing rebased or pushed
 *   (crew reads that marker as a recoverable strand, `delivery: 'stranded'`);
 * - `skipped` — the lift could not be DECIDED (no remote / fetch failed / git too old / a branch
 *   carrying its own commits); the worktree was never touched and the deliver script's own rebase
 *   stands, as before;
 * - `failed` — the lift was decided but its APPLICATION failed part-way; the worktree may hold a
 *   partial state, the deliver unit fails closed, nothing was pushed.
 * Open-ended (`string & {}`) so a newer engine's outcome parses in an older consumer.
 */
export type DeliverLiftOutcome =
  | 'unchanged'
  | 'lifted'
  | 'conflict'
  | 'skipped'
  | 'failed'
  | (string & {});

/** wicked-core#431 / F-3R2-013 — before the run's `deliver` Tool phase pushed, the engine LIFTED the
 *  run's work onto the remote default branch's CURRENT tip (in memory, `git merge-tree`) and said what
 *  that did (see {@link DeliverLiftOutcome}). Emitted once per deliver attempt, BEFORE the deliver
 *  unit's `repoChecksEvaluated` (when a re-verify ran — the tree that would ship is not the recorded
 *  verified tree) / `stepFailed` (conflict, failed, or a failed re-verify) / `unitDone`. The deliver
 *  gate never pushes a tree that was not verified: on `unchanged` / `lifted` the deliver command
 *  receives the verified remote-tip commit as `WICKED_DELIVER_VERIFIED_BASE` and crew's script refuses
 *  to rebase past it (`deliver: BASE MOVED since verification — …`). `type` alias on purpose. */
export type DeliverLiftEvaluatedEvent = {
  type: 'deliverLiftEvaluated';
  session: string;
  ord: number;
  attempt: number;
  outcome: DeliverLiftOutcome;
  /** The remote default ref the lift targets (`origin/main`), when one was resolved. */
  baseRef: string | null;
  /** The run branch's `HEAD` before the lift (the base the work was verified on). */
  baseBefore: string | null;
  /** The remote tip the work now sits on (`lifted`) or would have (`conflict`). */
  baseAfter: string | null;
  treeBefore: string | null;
  treeAfter: string | null;
  /** The paths the lift would conflict in (`conflict`); empty otherwise. */
  conflicts: string[];
  /** Why the lift was skipped / failed, or a disclosed degradation (a failed fetch); `null` otherwise. */
  note: string | null;
  /** (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) Every gate of the run aggregated,
   *  stamped with the delivered tree and the attempt. ABSENT on an older engine. */
  assurance?: AssuranceReceipt;
};

/** wicked-core#431 / F-3R2-009 — an `executes_code: false` phase (an evaluator, a recon rung, a
 *  review) asked to run a WRITE-CLASS tool (edit/write/delete/move, by ACP `kind` or by tool name) and
 *  the engine REFUSED the call at the carrier's permission boundary, answering the agent's own reject
 *  option. Fires on the ACP carrier (`carrier: 'acp'`) for a seat whose adapter is ADMITTED to input
 *  governance (claude, opencode). A guarded unit on an UNADMITTED ACP seat never starts an ACP turn —
 *  it is rerouted with `acpFallback {fallbackKind: 'read_only_requires_wrapped'}` and no per-call
 *  event exists on that route. A refused call costs the seat one tool call, not the phase a retry;
 *  the worktree guard ({@link EvaluatorMutatedWorktreeEvent}) remains the backstop for what a
 *  permission boundary cannot see (a `bash` heredoc). `type` alias on purpose. */
export type EvaluatorToolCallDeniedEvent = {
  type: 'evaluatorToolCallDenied';
  session: string;
  ord: number;
  attempt: number;
  /** The registry seat key (ACP-path convention, as `governanceUnenforced`). */
  cli: string;
  /** The carrier the refusal happened on — `'acp'` today. Open-ended for a future carrier. */
  carrier: 'acp' | (string & {});
  /** The tool the agent asked for, as it named it (`edit`, `write`, `str_replace_based_edit_tool`, …). */
  tool: string;
  /** The ACP `toolCall.kind` when the agent sent one (`edit`, `delete`, `move`, …); `null` otherwise. */
  kind: string | null;
  /** The path the call targeted, when its arguments carried one; `null` otherwise. */
  path: string | null;
  reason: string;
};

/** wicked-core#431 / F-3R2-013 — how the run's BASE commit was chosen when its worktree was minted:
 *  the engine fetches `origin` and, when the registered clone's `HEAD` is strictly behind the remote
 *  default branch's tip, bases the run on that tip — so the worker starts from the current code and
 *  the deliver lift has nothing to move. `lifted: true` = the base moved off the clone's `HEAD` by
 *  `behind` commits; `false` = `HEAD` was already the tip, or was ahead of / diverged from it (local
 *  unpushed work — kept, `note` says so), or no remote default ref resolved (`baseRef: null`).
 *  Emitted once per freshly minted worktree, BEFORE `worktreeReady`; a resumed run reuses its live
 *  worktree and emits nothing. Session-level (no `ord`). `type` alias on purpose. */
export type RunBaseResolvedEvent = {
  type: 'runBaseResolved';
  session: string;
  /** The remote default ref (`origin/main`), or `null` when none could be resolved. */
  baseRef: string | null;
  /** The commit the run worktree was minted from. */
  baseCommit: string;
  /** The registered clone's `HEAD` at mint time. */
  localHead: string;
  /** How many commits `localHead` was behind `baseRef`; `0` when not behind or unknown. */
  behind: number;
  /** Whether `git fetch origin` succeeded (a failed fetch is disclosed in `note`, cached refs used). */
  fetched: boolean;
  lifted: boolean;
  note: string | null;
  /** Wave 6 (F-7R2-013, api-types 0.36.0): the run branch the worktree was minted on
   *  (`wicked/<run id>`, sanitized), recorded on the session as `run_branch` beside `base_commit`
   *  so the run's diff is servable from the branch once the worktree is reaped. Absent on an
   *  engine predating wave 6. */
  runBranch?: string;
};

/** (api-types 0.106.0; wicked-core-ts >= 0.7.49) The run's QE acceptance decision changed at a
 *  unit's dispatch: the run's QE unit scored the run's diff (`qe.basis: 'diff'`, `required` or
 *  `waived`), or a creator dispatched after a waiver revoked it. From this point the decision is on
 *  the session's contract (`AgentSession.assurance.qe`). `type` alias on purpose. */
export type QeAcceptanceDecidedEvent = {
  type: 'qeAcceptanceDecided';
  session: string;
  ord: number;
  qe: QeAcceptanceDecision;
};

/** (api-types 0.134.0) The operator re-armed the judge of a `judge_unavailable` gate
 *  ({@link GateDecision.action} `rejudge`): attempt `attempt` re-reads attempt `fromAttempt`'s
 *  captured output with a judge drawn from `seats` (eligible when it was armed); the step's seat does
 *  not run. Emitted before `resumed`; that attempt's `gateEvaluated` says what the judge ruled.
 *  `type` alias on purpose. */
export type JudgeRerunRequestedEvent = {
  type: 'judgeRerunRequested';
  session: string;
  ord: number;
  attempt: number;
  fromAttempt: number;
  seats: string[];
  previousReason: string;
  by: string;
};

/** The gate-evidence events (wicked-core F-036/F-039, extended by wicked-core#431 — api-types 0.33.0
 *  added {@link WorktreeRestoredEvent}, {@link DeliverLiftEvaluatedEvent} and
 *  {@link EvaluatorToolCallDeniedEvent}) as a discriminated union for consumers that narrow on `type`;
 *  they also flow through the permissive {@link CoreEvent}. {@link RunBaseResolvedEvent} is
 *  session-level evidence and stands on its own. */
/**
 * Wave 6 (F-7R2-012, api-types 0.36.0) — a WORKER seat asked to run a REMOTE-WRITING command
 * (`git push`, `gh pr create|merge|edit|comment`, a `gh api` mutation, `gh release`, …) and the
 * engine REFUSED it: delivery is performed by the run's deliver phase (which lifts, re-verifies,
 * pushes and opens the PR so the ledger records it), never by a creator or evaluator seat. Emitted
 * on both carriers: the ACP permission bridge (`carrier: 'acp'`) answers the seat's permission
 * request with its reject option; the wrapped carrier's PreToolUse gate hook (`carrier:
 * 'wrapped_cli'`) blocks the call and the fold replays the record at the gate. A refusal costs the
 * seat one tool call, never the unit — the seat continues with `remedy`. Spelled exactly as
 * wicked-core's `CoreEvent::to_json` emits it. `type` alias on purpose (relays through the
 * `CoreEvent`-typed seams unchanged).
 */
export type WorkerToolCallDeniedEvent = {
  type: 'workerToolCallDenied';
  session: string;
  ord: number;
  attempt: number;
  /** The registry seat key. */
  cli: string;
  /** `'acp'` | `'wrapped_cli'`; open-ended for a future carrier. */
  carrier: 'acp' | 'wrapped_cli' | (string & {});
  /** The unit's role (`creator` | `evaluator` | `neutral`). */
  role: 'creator' | 'evaluator' | 'neutral' | (string & {});
  /** The tool the seat invoked (`Bash`, `bash`, `shell`, …). */
  tool: string;
  /** The command text the seat sent. */
  command: string;
  reason: string;
  /** What the seat was told to do instead ("delivery is performed by the run's deliver phase"). */
  remedy: string;
};

/**
 * DES-TEAMING-001 §5.2 / §7 (wicked-core#602, S3; api-types 0.40.0) — what became of HIGH monitor
 * advice for one attempt of a unit. The one mid-turn carrier is the ACP adapter's
 * `_session/steering` request, always sent with `idleBehavior: "promptRequired"` so a steer that
 * lands after the turn settled never starts a detached turn.
 *
 * - `carrier: 'acp_steering'` + `outcome: 'injected'` — the steer reached the running turn.
 * - `outcome: 'turn_ended'` — the adapter answered `promptRequired` (the turn had settled; nothing
 *   was started), or the turn ended with the steer unanswered. The advice goes to the gate.
 * - `outcome: 'refused'` — the adapter answered a JSON-RPC error (in `detail`); the turn continues.
 * - `outcome: 'not_delivered'` — the advice never rode a steer: `carrier: 'none'` when the unit's
 *   carrier has no mid-turn channel (wrapped, PTY, an ACP adapter not advertising steering), or
 *   `'acp_steering'` when the turn ended before the next tool-call boundary. `detail` says which.
 *
 * Every key is always present; `detail` is `null` when there is nothing to add. Spelled exactly as
 * wicked-core's `CoreEvent::to_json` emits it. `type` alias on purpose (relays through the
 * `CoreEvent`-typed seams unchanged).
 */
export type AdviceDeliveredEvent = {
  type: 'adviceDelivered';
  session: string;
  ord: number;
  attempt: number;
  /** `f-` + 16 lowercase hex per finding; one steer may carry several. */
  findingIds: string[];
  carrier: 'acp_steering' | 'none' | (string & {});
  outcome: 'injected' | 'turn_ended' | 'refused' | 'not_delivered' | (string & {});
  detail: string | null;
};

/**
 * (wicked-core#762) The engine ended an ACP turn itself: the worker's final message was followed by
 * `quietSecs` of silence (`WICKED_ACP_SETTLE_SECS`, default 600) with no tool call open, so the turn
 * is settled `Ok` with its `outputBytes` of output as the attempt's result and the wedged process is
 * dropped. Crew's stall watchdog reads it as a returned worker (never a reassign). Spelled as
 * wicked-core's `CoreEvent::to_json` emits it.
 */
export type AcpTurnSettledEvent = {
  type: 'acpTurnSettled';
  session: string;
  ord: number;
  attempt: number;
  cliKey: string;
  quietSecs: number;
  outputBytes: number;
};

/**
 * (wicked-core#418) An ACP session opened to replace a process the engine closed itself, and what
 * the cold start cost (`ms`, to the opened session): `reason` is `posture_switch`,
 * `fenced_unit_quiesced` or `turn_settled` (read an unknown token as a reason, never an error).
 */
export type AcpProcessRestartedEvent = {
  type: 'acpProcessRestarted';
  session: string;
  ord: number;
  attempt: number;
  cliKey: string;
  reason: 'posture_switch' | 'fenced_unit_quiesced' | 'turn_settled' | (string & {});
  ms: number;
};

/**
 * DES-TEAMING-001 §5.3 / §7 (wicked-core#602, S3; api-types 0.40.0) — the worker's answer to one
 * DELIVERED finding, read from its final output line `ADVICE <id>: ACCEPT|DECLINE — <reason>` (the
 * last line per id wins). The worker may decline and must say why: `reason` (≤2 KB) is its
 * evidence, and may be `""` — a refusal with no evidence is recorded as exactly that. A delivered
 * finding with no line emits nothing here and is `unanswered` in the team ledger. The gate, not the
 * monitor, decides.
 */
export type WorkerAdviceResponseEvent = {
  type: 'workerAdviceResponse';
  session: string;
  ord: number;
  attempt: number;
  findingId: string;
  disposition: 'accepted' | 'declined' | (string & {});
  reason: string;
};

/** The S3 team-advice events as a discriminated union for consumers that narrow on `type`; they
 *  also flow through the permissive {@link CoreEvent}. */
export type TeamAdviceEvent = AdviceDeliveredEvent | WorkerAdviceResponseEvent;

export type GateEvidenceEvent =
  | EvaluatorMutatedWorktreeEvent
  | RepoChecksEvaluatedEvent
  | WorktreeRestoredEvent
  | DeliverLiftEvaluatedEvent
  | EvaluatorToolCallDeniedEvent
  | WorkerToolCallDeniedEvent;

// ── P2 decisions-full observability events (wicked-core EVT-001/012/013) ────

/** P2 — a structured workflow def was selected; fires once per session, after SessionStarted and before
 *  the first UnitPlanned. Not emitted for free-text runs. `unitCount` is the number of phases. */
export interface WorkflowSelectedEvent {
  type: 'workflowSelected';
  session: string;
  workflowId: string;
  unitCount: number;
}

/**
 * (api-types 0.163.0, domain-graph-3) A loop step sent the run back for another pass: every unit
 * from `fromOrd` through `ord` was re-armed at a fresh attempt and the run goes on from `fromOrd`.
 * `pass` counts the passes the loop has sent back (1 after the first); `line` is the step's own
 * progress line ("Mapping wicked-crew · 3% → 12% → 19% · target 80% · page 4 · about 2 h left"),
 * possibly empty. One per loop rewind: a page that reaches the target, or stops at a budget ask
 * (whose `awaitingHuman.repeatLine` carries the line), emits none.
 */
export type StepRepeatedEvent = {
  type: 'stepRepeated';
  session: string;
  ord: number;
  fromOrd: number;
  pass: number;
  line: string;
};

/** P2 — a human approved a gate with an amendment text that was injected into the unit's description
 *  before re-dispatch. Fires after the amendment is persisted, before Resumed. Only emitted when
 *  the amendment text is non-empty. The canonical record for the HITL paper trail. */
export interface UnitReworkAmendedEvent {
  type: 'unitReworkAmended';
  session: string;
  ord: number;
  /** The raw amendment text supplied by the operator. */
  amendment: string;
  /** The unit's description after the amendment was injected. */
  updatedDescription: string;
  /**
   * WHICH unit received the text and WHY (api-types 0.38.0, additive; DES-L1 PR-1B, wicked-core-ts ≥
   * 0.7.27): `'cursor'` — the gated unit, today's approve-with-steer (`GateDecision.amendScope`
   * absent or `'cursor'`); `'creator'` — the first creator phase at/after the cursor
   * (`amendScope: 'creator'`); `'request_changes'` — the creator phase the gate rewound to, and
   * `amendment` then carries the evaluator's full findings + the operator's note;
   * `'accept_suggestion'` (wicked-core#467) — the same rewind after the operator adopted the
   * evaluator's pinned edit, and `amendment` names it. `'floor_fix'` (crew#891, wicked-core#782 /
   * #811) — an approve WITH A NOTE at the escalation gate of a READ-ONLY phase (worktree-guarded,
   * `executes_code: false`) whose own repo-checks floor denied it: a seat DISTINCT from that phase
   * makes the note's fix in the worktree, then only the floor re-runs (the phase does not run again;
   * its verdict stands and the floor decides). ABSENT on an engine before the field — read as
   * `'cursor'`.
   */
  scope?: 'cursor' | 'creator' | 'request_changes' | 'accept_suggestion' | 'floor_fix';
}

/** P2 — a worker's ApplyStepResult arrived and output is ready to be gated. Fires before GateDecided.
 *  `outputBytes` is the byte length of the worker's output; `stepStatus` is "ok" / "failed" /
 *  "cancelled" / "elicitation_failed" (DES-002) / "timed_out" (perf#4 — the engine's own turn
 *  ceiling, kept apart from "cancelled" so an operator cancel is never mistaken for a platform
 *  timeout); `governed` reflects whether the runner armed input governance for this unit. */
export interface UnitOutputCapturedEvent {
  type: 'unitOutputCaptured';
  session: string;
  ord: number;
  attempt: number;
  /** Byte length of the worker's raw output — distinguishes 0-byte from 8 MB truncated. */
  outputBytes: number;
  stepStatus: 'ok' | 'failed' | 'cancelled' | 'elicitation_failed' | 'timed_out';
  governed: boolean;
}

/**
 * A live streamed chunk of a worker's output for one dispatch of a unit, relayed verbatim over
 * `/ws` (api-types 0.5.1). High-volume live-stream frame: chunks arrive in emission order within
 * one `(session, ord, attempt)` scope; `attempt` separates a re-dispatch's stream from the
 * original's. The daemon's relay is allowlist-free, so this frame reaches `/ws` clients
 * unmodified even before a consumer names it (`tests/ws-relay-passthrough.test.ts`).
 */
export interface UnitOutputDeltaEvent {
  type: 'unitOutputDelta';
  session: string;
  ord: number;
  attempt: number;
  /** The streamed output text chunk. */
  text: string;
}

/** Foundation wave: a unit was planned with full phase metadata. */
export interface UnitPlannedEvent {
  type: 'unitPlanned';
  session: string;
  ord: number;
  description: string;
  stage: StageKind;
  role: PhaseRole;
  /** `consent_before` from wicked-core-ts 0.7.43 (core#801, crew#888). */
  gate: 'auto' | 'human_confirm' | 'human_confirm_if' | 'consent_before';
  skill_ref: string | null;
  has_validator_pin: boolean;
  executor_type: 'agent' | 'tool';
}

/**
 * Foundation wave: a unit was distributed with full routing detail.
 *
 * WIRE SPELLING (api-types 0.36.0, crew#533 follow-through): the engine's `CoreEvent::to_json` and
 * the napi frames spell these fields camelCase — `routingMethod`, `agreementPct`, `returned`,
 * `seated`, `dissent`, `degradedReason`, `seatConstraint` — exactly as `wicked-core-ts`'s own
 * `UnitDistributedEventJson` declares them; `packages/crew/tests/wire-contract.test.ts` pins this
 * interface against that type AND against a recorded frame. Pre-0.36 this interface declared the
 * snake_case spellings, which the engine never emitted — a consumer reading `degraded_reason` got
 * `undefined` and rendered a benched council as whole. The snake_case names stay for ONE minor as
 * `@deprecated` optional aliases (a normalising relay may still produce them); consumers read the
 * camelCase names. Every camelCase `Option` field is emitted unconditionally: `null`, never absent.
 */
export interface UnitDistributedEvent {
  type: 'unitDistributed';
  session: string;
  ord: number;
  /** The roster key of the assigned seat. */
  cli: string;
  /** How the seat was chosen: `'teamed'` — the deterministic pick, no council (wicked-core#590 S5;
   *  every seated unit of a new run) — an evaluator ≠ creator reassignment, or a deterministic tool
   *  execution. `'council'` / `'degraded'` are no longer emitted by a new run and stay for recorded
   *  frames. On `'teamed'` the council-only fields (`agreementPct`, `returned`, `seated`, `dissent`)
   *  are `null`. Consumers must render an unrecognised method as "routed", never as a council. */
  routingMethod: 'council' | 'degraded' | 'evaluator_distinct' | 'tool' | 'teamed';
  agreementPct: number | null;
  /** Ballots that came back. Read against `seated`. */
  returned: number | null;
  /** Seats CONVENED for the council that produced this assignment (`null` = unknown / not a council). */
  seated: number | null;
  dissent: number | null;
  /**
   * WHY the routing was degraded. Since wave 6 (F-7R2-006) the engine sets it on EVERY routing arm
   * whenever the eligible seat set is smaller than the configured roster — `"4 of 5 seats benched:
   * codex (signed out — launcher), pi (unauthenticated — ballot), …"` — not only for its `degraded`
   * arm, so a council that held on a fraction of its seats reads as degraded. `null` when whole.
   */
  degradedReason: string | null;
  /** WHY the candidate seats were narrowed BEFORE the council voted (core#401): a non-portable
   *  skill constrained the unit to a claude seat. `null` when every roster seat was a candidate. */
  seatConstraint: string | null;
  /**
   * The evaluator ≠ creator DISCLOSURE as a field (wicked-core#461, crew#556): `'creator_seat'` when a
   * review/test unit STAYS on a seat that built what it checks because no eligible seat distinct from
   * the builders admits it — a single-eligible-seat roster, or a bench that emptied the pool
   * (`degradedReason` then says which; on a bench-free single-seat roster it stays `null`, so this
   * field is the ONLY disclosure). `null` otherwise. The fallback seat is always a still-eligible one:
   * a benched or dead seat is never the fallback.
   *
   * OPTIONAL on this side of the wire deliberately: the engine emits the key unconditionally (`null`,
   * never absent — the `seatConstraint` rule) from the wicked-core release carrying #461 on, but an
   * older engine does not send it at all, and this contract must read frames from both. Consumers
   * guard with `== null`, never `=== undefined`.
   *
   * `'same_cli_instance'` (wicked-core#591/#595): the unit IS on a seat distinct from every builder
   * seat, but that seat runs the SAME cli as a builder (`claude#2` grading `claude#1`) — instance
   * distinctness removes the creator's context, not the model's blind spots, so it is a degraded
   * gate and disclosed. `'creator_seat'` dominates when both would apply. Consumers must treat an
   * unrecognised value as a disclosure too, never as "distinct".
   */
  distinctnessFallback?: 'creator_seat' | 'same_cli_instance' | null;
  /**
   * (crew#894, wicked-core#810 / #813; core-ts >= 0.7.44) How the unit's WORKER POOL was filled:
   * one creator plus monitors. `null` for a pool of 1 (the default) and a tool unit; ABSENT on an
   * older engine. A pool larger than the signed-in instances is seated SHORT and disclosed here
   * (`seated < requested`, `missing`, `shortfall`), never refused. Guard with `== null`.
   */
  pool?: UnitPoolSeating | null;
  /** @deprecated api-types 0.36.0 — the engine emits `routingMethod`; removed in 0.37. */
  routing_method?: 'council' | 'degraded' | 'evaluator_distinct' | 'tool' | 'teamed';
  /** @deprecated api-types 0.36.0 — the engine emits `agreementPct`; removed in 0.37. */
  agreement_pct?: number | null;
  /** @deprecated api-types 0.36.0 — the engine emits `degradedReason`; removed in 0.37. */
  degraded_reason?: string | null;
}

/** One APPROVED INTENT AMENDMENT (`AgentSession.intent_amendments`; wicked-core#555). */
export interface IntentAmendment {
  /** The human's own words — what the run's acceptance list now says. */
  text: string;
  /** The gate's cursor unit `ord`: the first unit the amendment reached. */
  ord: number;
  /** When it was decided, unix millis. */
  at: number;
}

/** One seat the wave-6 engine BENCHED for a run (`AgentSession.benched_seats`, F-7R2-006): never
 *  convened, never a failover or judge target, named in `unitDistributed.degradedReason`. */
export interface BenchedSeat {
  /** The roster key. */
  cli: string;
  /** Why — the launcher's words (`signed out`) or the engine's classification (`not_logged_in`,
   *  `unauthenticated`). */
  reason: string;
  /** Who benched it: `launcher` (the roster's health probe — crew's `council_eligible`), `ballot`
   *  (a council seat failure), `worker` (a unit's worker failed with an auth refusal), `judge`
   *  (the seat failed while judging another unit — wicked-core#449 @ 9e11685). */
  source: 'launcher' | 'ballot' | 'worker' | 'judge' | (string & {});
}

// ── Worker injection + reassignment events (core#93) ──────────────────────────

/** An operator message was injected into active worker sessions mid-run. */
export interface WorkerMessageInjectedEvent {
  type: 'workerMessageInjected';
  session: string;
  message: string;
  /** `"all"` or the cli_key that was targeted. */
  target: string;
  /** (0.161.0, DES-VOICE) Stamped by crew when the note was sent with {@link InjectMessageRequest.input} `voice`
   *  (on `/ws` and `GET /runs/:id/events`; also on the `workerMessageQueued` frame). Crew remembers spoken notes in
   *  memory, so one sent before a daemon restart reads as typed here; its `run.injected` audit line keeps it. */
  input?: 'voice';
}

/** `POST /runs/:id/cancel` (0.161.0): the body is optional; a bodiless cancel is unchanged. */
export interface CancelRunRequest {
  /** Why the person stopped it (≤ 2000 characters), said or typed: kept on the `run.cancelled` audit line. */
  reason?: string;
  /** (DES-VOICE) The person said the stop and confirmed it on screen. A person's only (403 otherwise). */
  input?: 'voice';
}

/** `POST /runs/:id/inject`: an operator note into the run's active worker(s). */
export interface InjectMessageRequest {
  message: string;
  /** `"all"` (the default) or a CLI key. */
  target?: string;
  /** (0.161.0, DES-VOICE) The person said this note and confirmed it on screen. A person's only (403 for a worker or
   *  plugin bearer); kept on the `run.injected` audit line and stamped on the note's frames. Grants nothing. */
  input?: 'voice';
}

/** A unit was stopped and re-dispatched to a different CLI (or re-routed via council). */
export interface UnitReassignedEvent {
  type: 'unitReassigned';
  session: string;
  ord: number;
  attempt: number;
  previousCli: string;
  /** `null` means the council was re-convened and its choice is the new assignment. */
  newCli: string | null;
}

// ── Governance types (crew#40/42/43) ───────────────────────────────────────────

/**
 * A registered governance policy (`wicked-governance::Policy`).
 * `effect`: `deny` | `allow_with_conditions` | `allow`.
 * `severity`: `high` | `medium` | `low`.
 */
export interface GovernancePolicy {
  id: string;
  kind: string;
  applies_to: string[];
  effect: 'deny' | 'allow_with_conditions' | 'allow';
  trigger: { contains?: string };
  obligations: string[];
  criteria: string;
  severity: 'high' | 'medium' | 'low';
  rule: string;
  /**
   * Withdrawn from enforcement (FINDING-038). Still listed — the record survives so past decisions
   * citing it stay explicable — but it can no longer decide a gate. Absent on policies written
   * before the field existed, which read as active.
   */
  retired?: boolean;
}

/**
 * The steering-type vocabulary (STEERING program) — one sub-page per type in the studio's
 * Steering surface. Enum-as-string on the wire; the engine's serde default is `architecture`,
 * so a rule row written before the field existed reads back as an architecture rule.
 */
export type SteeringType =
  | 'architecture'
  | 'development'
  | 'security'
  | 'testing'
  | 'operations'
  | 'compliance'
  | 'design-ux';

/**
 * A prescriptive conformance rule (`wicked-governance::ConformanceRule`).
 * `rule_type`: `pattern` | `policy`. `severity`: `info` | `warn` | `error` | `critical`.
 *
 * STEERING (unified model): the wiki/rules model and the old policy model merged into ONE
 * steering-rule model. The steering fields below are all optional on the wire — additive for
 * older consumers, and ABSENT on rows served by a pre-steering engine (wicked-core-ts < 0.7.5),
 * where absence reads as the serde defaults (`steering_type` architecture, `weight` 1.0, no
 * enforcement half). A rule WITHOUT `effect` is recall-only, exactly as before the merge; a rule
 * WITH one participates in decide()/select() the way a `GovernancePolicy` used to.
 *
 * `POST /governance/rules` accepts optional `If-Match: "<revision>"` (quotes optional).
 * A missing rule or revision mismatch answers 409 `{ code: 'rule_changed', error, revision }`,
 * with the current revision or `null` when absent. Success returns `{ status: 'ok', revision? }`;
 * `revision` is included only when the saved rule can be read back.
 */
export interface ConformanceRule {
  /** Read-only, server-set content revision; ignored on write. */
  readonly revision?: string;
  id: string;
  rule_type: 'pattern' | 'policy';
  statement: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  confidence: number;
  /**
   * Facets. `language` / `layer` / `framework` are wildcards (absent = every value). `project`
   * (api-types 0.77.0, DC-S3; engine >= wicked-core-ts 0.7.35) is ASYMMETRIC: a rule with no project
   * applies everywhere; a rule with one is recalled only for that project. A landed policy proposal
   * keeps its `project` facet here.
   */
  targets: { language?: string; layer?: string; framework?: string; project?: string };
  symbol_ref?: string;
  compliance?: { framework: string; control_id: string };
  /** Where the rule came from. Doc-ingested rules keep `path@sha#id` in `ref`; UI/chat-authored
   *  rules carry `source: "ui"` / `source: "chat"` — first-class provenance, not second-class. */
  provenance: { source: string; ref?: string; source_kinds: string[] };
  /** Withdrawn from recall. Same contract as {@link GovernancePolicy.retired}. */
  retired?: boolean;
  /** Which Steering sub-page this rule belongs to. Engine default: `architecture`. */
  steering_type?: SteeringType;
  /** Phases / tools this rule is selected for (inclusion — {@link GovernancePolicy.applies_to} semantics). */
  applies_to?: string[];
  /** Exclusion twin of `applies_to`: phases / tools this rule is NEVER selected for. */
  excludes?: string[];
  /** Ordering within a severity band + gate priority. Engine default: 1.0. */
  weight?: number;
  /**
   * Enforcement half (from the retired policy model). Absent ⇒ the rule is RECALL-ONLY: it is
   * surfaced to workers but never enters decide()/select(), so it can neither block a gate nor
   * `catch` an eval sample — which is why a store of effect-less rules evals to "every bad
   * sample is a gap" (api-types 0.27.0, the #394/#395 companion). `deny` blocks (the only effect
   * the evals credit as a catch); `warn` surfaces without blocking (the operator-authorable
   * middle band); `allow_with_conditions` permits with obligations; `allow` permits outright.
   */
  effect?: 'deny' | 'warn' | 'allow_with_conditions' | 'allow';
  trigger?: { contains?: string };
  obligations?: string[];
  /** The frozen acceptance-criteria text (becomes a claim's `criteria` when the rule decides a gate). */
  criteria?: string;
  /**
   * Unix-SECONDS timestamp of when this rule FIRST entered the store — the "added" time the Steering
   * surface sorts + date-filters on (NOT the latest-edit time), stamped once by the engine on first
   * create and preserved across updates (api-types 0.23.0).
   *
   * WIRED-BUT-PENDING A CORE-TS BUMP: the field exists on the engine's `ConformanceRule`
   * (wicked-core `conformance.rs`, serialized with `skip_serializing_if = Option::is_none`), but it
   * landed AFTER the published `core-ts-v0.7.16` this daemon builds against — so a rule served by
   * the current binding carries NO `created_at`. The daemon passes the field through verbatim
   * (`listConformanceRules` returns the parsed rows unchanged), so it begins flowing the moment
   * crew re-pins to a core-ts that includes it — no daemon change needed. ABSENT — never
   * fabricated — on any rule the engine did not stamp (pre-field rows, and every row from a
   * pre-bump binding), so a `since`/`until` filter cannot assert an undated rule in range.
   */
  created_at?: number;
  /** (api-types 0.77.0, DC-S1/DC-S3) The rule ids this rule replaces. Absent when it replaces none. */
  supersedes?: string[];
}

/** Facet query for `GET /governance/rules/preview`. All fields are optional. */
export interface RulePreviewQuery {
  language?: string;
  layer?: string;
  framework?: string;
  severity?: string;
  rule_type?: string;
}

/**
 * Facet query for `GET /governance/rules` (the wiki BROWSE surface). Unlike
 * {@link RulePreviewQuery} — whose recall semantics treat an absent rule facet as a wildcard
 * match, enforcement's question — browse filters are EXACT matches over the listed rows
 * ("show me the rules tagged `layer=api`"), and `status` keeps retired rules reachable so the
 * kill switch stays visible (`all` is the default).
 */
export interface RuleBrowseQuery {
  severity?: 'info' | 'warn' | 'error' | 'critical';
  layer?: string;
  rule_type?: 'pattern' | 'policy';
  status?: 'active' | 'retired' | 'all';
  /**
   * Steering-type facet (the Steering sub-page's filter). Answers 501 on a pre-steering engine
   * (wicked-core-ts < 0.7.5): rows there carry no `steering_type`, so an empty answer would
   * impersonate "no rules of that type".
   */
  type?: SteeringType;
  /**
   * Boolean spelling of the retire filter: `true` ⇒ `status=all`, `false` ⇒ `status=active`.
   * Mutually exclusive with `status` — sending both is a 400 (two spellings of one filter can
   * contradict, and picking a winner silently would answer a question the caller didn't ask).
   */
  include_retired?: 'true' | 'false';
  /**
   * Inclusive LOWER date bound (api-types 0.23.0): keep only rules with `created_at >= since`.
   * Unix SECONDS, a non-negative integer (a present-but-non-integer value is a 400). Applied
   * server-side over the listed rows, alongside the facet filters. A rule with NO `created_at`
   * is EXCLUDED whenever `since` (or `until`) is set — see {@link ConformanceRule.created_at}: on
   * a pre-bump core-ts binding NO rule carries the field, so this filter narrows to empty until the
   * engine surfaces it. Omitted ⇒ no lower bound.
   */
  since?: string;
  /**
   * Inclusive UPPER date bound (api-types 0.23.0): keep only rules with `created_at <= until`.
   * Same units/validation/undated-exclusion as {@link RuleBrowseQuery.since}. Omitted ⇒ no upper
   * bound.
   */
  until?: string;
}

// ── Steering management (STEERING program) ──────────────────────────────────────

/**
 * One entry of a `POST /governance/steering/import` batch: either a frontmattered markdown
 * document (`kind: 'doc'` — the same format `rules ingest --dir` consumes) or a ready rule
 * object (`kind: 'rule'`). Every entry runs through the engine's ingest normalize/validate
 * path, fail-closed PER ENTRY: one bad entry rejects alone, the rest still land.
 */
export type SteeringImportEntry =
  | { kind: 'doc'; name?: string; content: string }
  | { kind: 'rule'; rule: ConformanceRule };

/** The `POST /governance/steering/import` request body (JSON — this daemon speaks no multipart). */
export interface SteeringImportBody {
  /** The page's inferred steering type, applied as the DEFAULT `steering_type` for entries that omit one. */
  type?: SteeringType;
  entries: SteeringImportEntry[];
}

/** Per-entry outcome of a steering import (same order as the submitted batch). */
export interface SteeringImportResult {
  /** Index into the submitted `entries` array. */
  index: number;
  /** The doc entry's `name`, when one was given. */
  name?: string;
  status: 'imported' | 'rejected';
  /** Rule ids the entry minted (a doc can mint several; a rejected entry mints none). */
  ids?: string[];
  /** Why the entry was rejected (present only on `rejected`). */
  error?: string;
}

/** The `POST /governance/steering/import` 200 body — 200 even with rejections: per-entry results ARE the answer. */
export interface SteeringImportResponse {
  results: SteeringImportResult[];
  imported: number;
  rejected: number;
}

/**
 * The `POST /governance/steering/author` request body — "add with chat". Launches a governed
 * authoring run (the `steering-author` workflow) that analyzes the named files/directories plus
 * the operator's intent and emits PROPOSED steering rules at a human gate (the TH-12
 * propose-as-gate pattern): the run PAUSES `awaiting_human` after the propose phase, and the
 * operator approves/amends/rejects through the standard `POST /runs/:id/gate`. On APPROVE the
 * daemon lands the proposal into the rules store with `provenance.source: "chat"` and the gate
 * response carries a {@link SteeringLandingResult} — the run itself writes nothing to any store.
 */
export interface SteeringAuthorBody {
  /** The operator's conversational intent — what steering to author, and why. */
  instructions: string;
  /** Default `steering_type` for the proposed rules (the page's inferred type). */
  type?: SteeringType;
  /** ABSOLUTE paths on the daemon host (files or directories) the run should analyze. */
  paths?: string[];
  /** Inline documents — written into the run's steering inbox on the daemon host and analyzed like `paths`. */
  documents?: { name: string; content: string }[];
  /** Registered repo to run within (the run analyzes that worktree's context too). */
  repoRef?: string;
  /** Stable run id; minted when omitted. */
  sessionId?: string;
}

/** Where a landed steering proposal was read from, most-preferred first: the propose phase's
 *  machine-readable artifact file, the propose unit's stored transcript, the cached gate prompt. */
export type SteeringProposalSource = 'deliverable' | 'transcript' | 'gate-prompt';

/**
 * The `landing` field on the `POST /runs/:id/gate` (and gated `POST /runs/:id/resume`) 200 body
 * — present ONLY when the approved gate was a `steering-author` propose gate (crew#388). It is
 * how the skin learns the approved chat proposal actually reached the rules store — or, loudly,
 * that it did not: on `failed` the run still advanced (the approve stands) but `error` carries
 * the operator-readable reason, mirrored on the audit trail as
 * `governance.steering.landing_failed`. Landed rules are audited per rule as
 * `governance.rule.upserted` with the chat provenance. Idempotent: a replayed approve reports
 * `alreadyLanded: true` and re-lands nothing. An approve WITH an amend note lands the proposal
 * UNCHANGED — the amend steers the RUN, not the rule text. A reject lands nothing.
 */
export interface SteeringLandingResult {
  outcome: 'landed' | 'failed';
  /** Rule ids actually upserted (all of them on `landed`; the partial set on a partial `failed`). */
  ruleIds: string[];
  /** Where the proposal was read from. Absent when no source yielded one. */
  source?: SteeringProposalSource;
  /** `true` when a replayed approve found the durable landing marker — nothing was re-landed. */
  alreadyLanded?: boolean;
  /** Present iff `outcome: "failed"` — the loud, operator-readable reason. */
  error?: string;
  /** (api-types 0.160.0) The drafted rules the approve's `keepRules` left out: never landed. */
  declinedIds?: string[];
  /** (api-types 0.224.0, crew#1846) Drafted ids already used on the store, landed under a new id (`from` → `to`) so
   *  the rule that held the id is untouched. Each is audited on its `governance.rule.upserted` entry (`draftedId`). */
  reminted?: Array<{ from: string; to: string }>;
  /** (api-types 0.224.0, crew#1846) Rules this run landed at an earlier approve and this approve updated in place (a
   *  send-back re-approve), audited with `replaced: true`. A landing never replaces a rule another author wrote. */
  replacedIds?: string[];
}

/**
 * `GET /governance/steering/author/:runId/draft` (api-types 0.160.0, program DES-LEARN §3.1): a
 * steering-author run's drafted rules, normalized exactly as the landing lands them. `ready` is true once
 * the propose step has run and the run waits at a gate; until then `rules` may be empty. 404 for an
 * unknown run or one that is not steering-author (`code: "not_steering_author"`).
 */
export interface SteeringDraftResponse {
  runId: string;
  ready: boolean;
  rules: ConformanceRule[];
  source?: SteeringProposalSource;
  /** (api-types 0.236.0, crew#1982) When `ready`: the ord of the gate the engine's record shows open, the gate these
   *  drafts are answered at. Send it as `GateDecision.ord` with `keepRules`. ABSENT when not ready. */
  gateOrd?: number;
  /** (api-types 0.236.0, crew#1982) When `ready`: which OPENING of that gate the drafts were read at (the record's
   *  `gate_seq`, core#1808). Send it as `GateDecision.gateSeq` with `keepRules`. When the gate has re-opened since (at
   *  the same ord too), the answer is a **409** `gate_changed` and nothing lands. When it has closed and not re-opened,
   *  the answer is refused as any answer to a closed gate is (a 409), and nothing lands. ABSENT when not ready, or on an
   *  engine that does not number openings (never invented). */
  gateSeq?: number;
}

// ── Personality (api-types 0.160.0, program DES-LEARN §3.3) ──────────────────────────────────────

/** 0 = the left word, 2 = the right word: length short..thorough, warmth plain..warm, pushback goes
 *  along..challenges, initiative asks first..just starts. */
export type PersonaDial = 0 | 1 | 2;
export type PersonaHabit = 'says-unchecked' | 'tables' | 'cites' | 'names';

/** `PUT /persona`'s `persona`: how the orchestrator talks. Tone only: never read by a gate, review, QE or rule. */
export interface PersonaInput {
  /** 1..40 characters. */
  name: string;
  /** `#rrggbb`. */
  colour: string;
  dials: { length: PersonaDial; warmth: PersonaDial; pushback: PersonaDial; initiative: PersonaDial };
  habits: PersonaHabit[];
  /** At most 500 characters, about tone. */
  notes?: string;
}

export interface Persona extends PersonaInput {
  /** 1 on the first save of a scope, one more on each save. */
  version: number;
  /** Unix ms. */
  updatedAt: number;
}

/** `user`, or `project:<id>` for one project's override. */
export type PersonaScope = 'user' | `project:${string}`;

/** `GET /persona`: the person's own, every project override, and the voice block each adds to what a chat
 *  seat is told (the project's override, else the person's, rides every chat's scope statement). */
export interface PersonaResponse {
  user: Persona | null;
  projects: Record<string, Persona>;
  voice: { user: string | null; projects: Record<string, string> };
}

/** `PUT /persona` body: a person only (403 otherwise); 404 for an unknown project. */
export interface PersonaPutBody {
  scope: PersonaScope;
  persona: PersonaInput;
}

export interface PersonaSaved {
  scope: PersonaScope;
  persona: Persona;
  voice: string;
}

/** `DELETE /persona?scope=project:<id>`: removes a project's override (a person only). */
export interface PersonaRemoved {
  removed: true;
  scope: PersonaScope;
}

// ── First run (api-types 0.160.0, program DES-LEARN §4) ──────────────────────────────────────────

/** `GET /setup/known` (operator trust): what studio shows before it asks. A fact that cannot be read is
 *  `null` or empty, never guessed. */
export interface SetupKnown {
  /** The global git identity; null when neither name nor email is set. */
  git: { name: string | null; email: string | null } | null;
  /** Tracked source files by language across the registered repositories (`git ls-files`), at most 6. */
  languages: Array<{ name: string; files: number; share: number }>;
  filesCounted: number;
  /** Git checkouts one level under the home's code folders and the registered repositories' folders,
   *  not registered yet (at most 24). `path` is absolute: register with `POST /repos {name, rootPath}`. */
  nearby: Array<{ name: string; path: string }>;
  /** api-types 0.214.0 (crew#1527): whether delivery can push before the first job. Absent on an older daemon. */
  delivery?: DeliveryReadiness;
}

/**
 * api-types 0.214.0 (crew#1527): can a GitHub pull request be opened before the first job? On a github.com origin the
 * daemon RUNS the deliver step's own credential lines in its shell and environment (so the token delivery would use,
 * an exported `GH_TOKEN` or `GITHUB_TOKEN` included, is the one checked), asks GitHub who that token is (`gh api user`,
 * which refuses an expired or revoked token and an exported token of another account than the push identity), and asks
 * git for the author and committer as wicked-core does before a seat commits (`git var`). Anything that could not be
 * checked is `ready: null`. Checks the daemon-wide push identity only: a repository's own (`deliverIdentityByRepo`) and
 * an Azure DevOps origin are checked at launch, and a repository-local git identity is not seen. The system page's
 * `delivery` infra row is the same answer, through the same 4 s-bounded read.
 */
export interface DeliveryReadiness {
  /** The daemon's default for a launch that does not say: `pr` opens a pull request, `none` keeps the work on its
   *  branch. studio's composer always says, from its own "Open a PR when a build run finishes" preference. */
  deliverDefault: 'pr' | 'none';
  /** Can a GitHub pull request be opened now? `true` = yes; `false` = a job that asks for one would stop at its deliver
   *  step; `null` = could not check (a timeout, GitHub or git not answering, a read that failed). Answered whatever
   *  `deliverDefault` says. */
  ready: boolean | null;
  /** The GitHub credential delivery would use, as its own credential lines resolved it. */
  github: DeliverCredentials;
  /** The GitHub login a pull request opens as: what `gh api user` answered inside the deliver shell (after its login
   *  profile). When delivery would refuse, the push identity that shell resolved (`deliverIdentityLogin`, else its
   *  `GH_ACCOUNT`), if any; when the check could not run, the configured `deliverIdentityLogin`, if any. Never read
   *  from the daemon's own environment. */
  pushAs: string | null;
  /** The git author commits carry, as git resolves it (`GIT_AUTHOR_*`, `author.*`, `user.*`); `null` when none is
   *  configured or it could not be read. */
  gitAuthor: { name: string | null; email: string | null } | null;
  /** One sentence: what a pull-request delivery will do now. Never the author's email. */
  reason: string;
  /** What to do when not ready (commands, or delivering locally); `null` when ready. */
  fix: string | null;
}

// ── Skills — the daemon-owned garden plugin root, published as immutable snapshots (api-types 0.28.0) ──
//
// api-types 0.29.0 (design amendment v3.6, crew #490): the installer-managed copy
// `<config dir>/plugins/wicked-garden` is a LAST-resort seed source — `SkillSourceKind` gains
// `installer-copy`, and `DiagnosticsSkillsFinding.kind` gains the persistent `skills.source` warning
// and the fail-closed `skills.manifest` error.
//
// Skills are files (skills keystone, design v3 + amendments v3.1/v3.2). The daemon owns ONE
// effective `wicked-garden`-shaped plugin root — `<state home>/skills/effective/`, the dependency
// closure of the installed plugin: `.claude-plugin/{plugin.json,archetypes.json,components.json}`,
// `skills/**` (nested layout verbatim), `scripts/**` minus CI + dev tools, `schemas/`,
// `docs/examples/`, `pyproject.toml`, `uv.lock` — seeded from the LIVE installed plugin into a
// content-addressed `baseline/<contentHash>/`. The operator edits files in place, replaces a
// skill, adds one, disables one (manifest state — the files stay), resets one (content from the
// baseline; never enablement). Nothing a worker runs is read from `effective/`: PUBLISHING
// validates the whole tree and writes an IMMUTABLE, read-only `snapshots/<gen>/` (enabled skills
// only, closure included, `snapshot.json`, and the generated delivery views —
// `views/copilot/.github/skills/<name>/` holding the enabled PORTABLE skills, part of the content
// hash), then flips `current -> snapshots/<gen>`; the engine receives the resolved snapshot path
// as `WICKED_SKILLS_SNAPSHOT`. The daemon NEVER writes into the user's own CLI directories
// (`~/.codex`, `~/.pi`, `~/.copilot`, `~/.config/opencode`, `~/.claude`): skills reach non-Claude
// workers only through per-launch, wicked-owned delivery core performs from the snapshot (v3.2) —
// a CLI without a lever (codex today) runs without wicked skills, and a unit on such a seat that
// requires one is REFUSED at launch (no proceed-with-disclosure setting exists).
// `/skills` is a file manager whose EVERY mutation is CAS-guarded (`expectedRevision`) and
// answers 2xx `{verdict, findings[], revision}` — a `blocked` verdict is a normal response,
// including a publish refused because one is in flight (`publish-in-flight`) or aborted because the
// root changed under it (`root-changed`), neither of which wrote anything. 409 (`{error, revision}`)
// is EXCLUSIVELY a stale `expectedRevision` (a CAS conflict).

/** What a skill IS, from its frontmatter — fork-first: `context: fork` → fork worker (a subagent
 *  body); else `user-invocable: true` → router (an operator-facing entry point); else module (a
 *  nested reference skill routers/workers pull in). */
export type SkillKind = 'router' | 'fork-worker' | 'module';

/** `shipped` = every own file byte-identical to the baseline; `override` = a shipped skill with
 *  edited/replaced files; `user-added` = no baseline (added through the API, or upstream dropped
 *  it while the operator's edits were kept). */
export type SkillProvenance = 'shipped' | 'override' | 'user-added';

/** Where a baseline was captured from. Automatic order: `claude-plugin-cache` is the
 *  marketplace cache under each Claude config dir; `installer-copy` is the Claude installer copy
 *  (`plugins/wicked-garden`), used when no usable Claude cache exists and flagged by `skills.source`;
 *  `npm-global` is the wicked-garden npm package found through PATH or beside crew;
 *  `codex-plugin-cache` is the highest valid version across Codex marketplaces under
 *  `<CODEX_HOME or ~/.codex>/plugins/cache/<marketplace>/wicked-garden/<version>`.
 *  `checkout` is an explicit git working tree; `directory` any other explicit plugin root.
 *  Explicit WICKED_CREW_SKILLS_SOURCE overrides automatic discovery. */
export type SkillSourceKind = 'claude-plugin-cache' | 'installer-copy' | 'npm-global' | 'codex-plugin-cache' | 'checkout' | 'directory';

/** The per-baseline `uv sync` state (`<baseline>/.venv`, provisioned once per content hash — the
 *  publish that needs it AWAITS it — and shared read-only by every snapshot that links it):
 *  `pending` until a successful publish records it, `synced` on success (the snapshot carries a
 *  `.venv` link), `skipped` when the bundle carries no `pyproject.toml` (nothing to provision; no
 *  link). `failed` (uv missing or a sync error) is BLOCKING for the publish (`venv-failed`) and is
 *  therefore never the recorded state of a published baseline — the record keeps its previous
 *  value; a later publish retries. */
export type SkillVenvState = 'pending' | 'synced' | 'failed' | 'skipped';

/** One captured baseline — keyed in `SkillManifest.baselines` by the content hash of its bundle
 *  (sorted relative paths + sha256 digests), never by the version string alone: two installs of
 *  "12.32.0" with different bytes are two baselines. */
export interface SkillBaselineRecord {
  /** `version` from the source's `.claude-plugin/plugin.json`. */
  plugin_version: string;
  source: { kind: SkillSourceKind; path: string };
  /** HEAD sha for a `checkout` source; `null` otherwise (or when git could not answer). */
  git_sha: string | null;
  /** ISO-8601 instant the baseline was captured. */
  captured_at: string;
  venv: SkillVenvState;
}

/**
 * Why a skill's text cannot be followed on a non-Claude CLI (F-079, api-types 0.34.0; design W4
 * §5.1 — the same tokens wicked-garden's own lint reports):
 *
 *   - `plugin-root` — the text contains `${CLAUDE_PLUGIN_ROOT}` (only Claude Code substitutes it);
 *   - `skill-dir-var` — the text contains `${CLAUDE_SKILL_DIR}` (likewise Claude-only);
 *   - `cwd-script` — an interpreter invokes a plugin script by a path relative to the worktree cwd
 *     (`python3 scripts/domain/extract_loop.py`) instead of the `wicked-garden run …` launcher;
 *   - `relative-link` — a `../` link whose target exists in the bundle (the flat `<name>/SKILL.md`
 *     layout of every non-Claude install cannot follow it);
 *   - `cross-skill-path` — a path (plugin-root or `../`) that lands in ANOTHER skill's directory;
 *     the portable form names that skill (`wicked-garden-<x>`) instead;
 *   - `requires-harness:claude` — the author declared `metadata.requires-harness: claude` in the
 *     frontmatter: the skill genuinely needs the Claude harness (not an authoring defect).
 *   - `claude-dispatch` (api-types 0.38.0; crew ≥ 0.7.36, DES-L6 D-21) — the body CALLS a Claude
 *     Code dispatch primitive (`Task(`, `Skill(`, `context: fork`, `AskUserQuestion`, `TaskCreate`)
 *     that no other seat has: a pi/opencode/codex worker cannot follow it. The portable form is the
 *     plain-prose Hand-off paragraph. Reported by the publisher; garden's lint fails the same
 *     skill (12.38.0). An older daemon never emits the token.
 */
export type SkillPortabilityReason =
  | 'plugin-root'
  | 'skill-dir-var'
  | 'cwd-script'
  | 'relative-link'
  | 'cross-skill-path'
  | 'requires-harness:claude'
  | 'claude-dispatch';

/** Per-reason portability of a skill (F-079, api-types 0.34.0) — reported beside `portable`. */
export interface SkillPortability {
  /** The same value as `SkillEntry.portable`: `reasons.length === 0`. */
  portable: boolean;
  /** Sorted, unique. Empty when portable. */
  reasons: SkillPortabilityReason[];
  /** Up to five anchors, `<plugin-relative file>:<line>`, one per hit in file order — where the
   *  offending text sits (the drawer's "why" and the operator's path to the line). */
  evidence?: string[];
}

export interface SkillEntry {
  /** Plugin-relative directory, nested layout preserved (`skills/engineering/frontend`). Never
   *  renamed — sibling `../` links depend on it. */
  dir: string;
  kind: SkillKind;
  /** Core-by-reference: in the registered-reference closure — a `skill_ref` of a workflow the
   *  daemon knows (core drop-ins, crew-generated, user-registered) or a skill one of those names in
   *  its SKILL.md (repo-learn → search, mem). Disabling or renaming it is blocking. */
  core: boolean;
  /** `false` when the skill's files carry any `SkillPortabilityReason` — Claude-only: excluded from
   *  the snapshot's `views/copilot/` and from the per-launch skill lists core builds for the other
   *  CLIs. `portable` is the admission key for every non-Claude view (design v3.2); the reasons
   *  are reported per token in `portability` (api-types 0.34.0). wicked-garden ≥ 12.33 authors
   *  every skill portably, so a non-portable row there is either an older garden or a skill that
   *  declares `requires-harness: claude`. */
  portable: boolean;
  /** Per-reason portability (F-079, api-types 0.34.0): `portable` again, the sorted unique
   *  `reasons`, and up to five `file:line` anchors. Absent on manifests written by a daemon older
   *  than 0.7.30 — treat absence as "reasons unknown". */
  portability?: SkillPortability;
  /** Manifest state, orthogonal to content: a disabled skill's files stay in `effective/` and are
   *  excluded from the next published snapshot. Reset never flips it. */
  enabled: boolean;
  provenance: SkillProvenance;
  /** ISO-8601 instant of the last edit/replace/add through the API; `null` when untouched. */
  editedAt: string | null;
  /** A refreshed baseline changed a file this skill overrides — the new side is readable as
   *  `?side=baseline` for diffing; the operator's content is kept. */
  upgradeAvailable: boolean;
  /** `upgradeAvailable`, or the last refresh found a name collision (upstream now ships a skill
   *  under this user-added name at another dir). Cleared by reset / a later refresh. */
  conflict: boolean;
  /** The held-back UPSTREAM skill's directory in the current baseline when the last refresh found a
   *  name collision (upstream ships this name at another dir than the operator's skill); `null`
   *  otherwise. `GET /skills/:name/files/*path?side=baseline` reads THIS directory for such a skill,
   *  so the two sides of the collision are comparable — the answer's `path` names the file actually
   *  read (api-types 0.28.0). Re-derived by every refresh. */
  upstreamDir: string | null;
  /** (api-types 0.230.0, crew#1703) Who added it, when it was not the operator: `pack:<pack name>` for a skill an editor
   *  pack installed. Such a skill is the pack's, not an operator change: it never stops the daemon's garden
   *  auto-refresh, and a refresh leaves it as it is. Absent for every other skill. */
  origin?: string;
}

/** One managed file (plugin-relative path → hashes). `baselineHash` `null` = user-added file;
 *  `effectiveHash` `null` = a baseline file absent from `effective/` (removed by a direct
 *  filesystem edit — reset restores it; the skill reads `override` until then). */
export interface SkillFileRecord {
  baselineHash: string | null;
  effectiveHash: string | null;
  /** The hash this file had in the most recent published snapshot; `null` = never published. */
  lastPublishedHash: string | null;
  /** The last refresh saw BOTH sides change (kept the effective side). */
  conflict: boolean;
}

/** The most recent publish. */
export interface SkillPublishedRecord {
  gen: number;
  /** Hash over the snapshot's files (sorted relative paths + sha256 digests), `snapshot.json` excluded. */
  contentHash: string;
  /** ISO-8601 instant. */
  at: string;
  /** sha256 of the exact `snapshot.json` bytes publish wrote. `snapshot.json` is excluded from the
   *  content hash, so the crew-owned manifest AUTHENTICATES it: `current` verifies only the
   *  generation this record names, with metadata hashing to this value (api-types 0.28.0). */
  snapshotHash: string;
}

/** `<skills root>/manifest.json` — the state of the daemon-owned root. (The v3 mirror ledger is
 *  withdrawn with the mirror — design v3.2 §1: the daemon never writes into the user's CLI dirs.) */
export interface SkillManifest {
  version: 2;
  /** Monotonic; bumped by EVERY mutation. Every mutating request carries it as `expectedRevision`. */
  revision: number;
  /** Content hash of the current baseline (`baseline/<hash>/`). */
  baseline: string;
  baselines: Record<string, SkillBaselineRecord>;
  /** Keyed by frontmatter `name` (`wicked-garden-<dir segments joined by '-'>`). */
  skills: Record<string, SkillEntry>;
  /** Every managed file under `effective/`, plugin-relative. */
  files: Record<string, SkillFileRecord>;
  published: SkillPublishedRecord | null;
}

/** `GET /skills` 200 body. 503 when the root is not seeded (no installed plugin was found) or when
 *  `current` exists but fails verification (realpath outside `snapshots/`, malformed
 *  `snapshot.json`, content hash mismatch) — a corrupt root is a loud error, never an empty catalog. */
export interface SkillsManifestResponse {
  manifest: SkillManifest;
  revision: number;
  /** The resolved skills root on the daemon host (`<state home>/skills` by default). */
  root: string;
  /** The VERIFIED published snapshot `current` resolves to, or `null` before the first publish.
   *  `path` is the absolute REAL path of `snapshots/<gen>` — byte-identical to the one input the
   *  engine is handed (`WICKED_SKILLS_SNAPSHOT`; design v3.1 §2). `rules` / `drift` (api-types
   *  0.36.0, F-083 / crew#535) ride beside it on a daemon ≥ 0.7.30 — absent on an older one. */
  current: {
    gen: number;
    path: string;
    /** The portability rules the generation was published under vs the rules this daemon runs:
     *  `recorded` is `null` for a generation predating the identity (0.7.29 and earlier);
     *  `stale: true` = they differ and the daemon raised `skills.stale-rules`. */
    rules?: {
      recorded: PortabilityRulesIdentity | null;
      running: PortabilityRulesIdentity;
      stale: boolean;
    };
    /** The rows whose portability derives differently under the running rules than the snapshot
     *  recorded — the `skills.stale-rules` warning names up to five; the list carries the rest.
     *  `recorded.reasons` is `null` for a row written before per-reason portability (0.34.0). */
    drift?: SnapshotRowDrift[];
  } | null;
  /**
   * The wicked-garden plugin INSTALLED on this host right now (wicked-studio#388) — so a surface
   * can say when the daemon's baseline, and therefore every snapshot published from it, is behind
   * the operator's install. `null` = no plugin is installed (the unseeded case the 503 covers);
   * absent on a daemon older than the release carrying it. Compare `installed.baseline` with
   * `manifest.baseline`: different = Refresh baseline, then Publish.
   */
  installed?: InstalledPlugin | null;
  /**
   * Whether a `POST /skills/publish` is running on the daemon right now (crew#852; api-types
   * 0.94.0) — its validate / hash / stage / lock run paced on the event loop, so this read answers
   * while it runs, and `current` names the PREVIOUS generation until the publish commits and flips
   * it (a reader sees the old generation or the new one, never half). A second publish in that
   * window is the 2xx `publish-in-flight` envelope. Absent on a daemon older than 0.8.4.
   */
  publishing?: boolean;
}

/** `SkillsManifestResponse.installed` — the live plugin's identity (wicked-studio#388). */
export interface InstalledPlugin {
  source: { kind: SkillSourceKind; path: string; plugin_version: string };
  /** HEAD sha for a `checkout` source; `null` otherwise (or when git could not answer). */
  git_sha: string | null;
  /**
   * The content hash of the INSTALLED bundle, comparable with `SkillManifest.baseline` — the same
   * identity `POST /skills/refresh-baseline` decides on, never the version string (two installs of
   * one version with different bytes are two baselines). `null` when the bundle could not be read,
   * and then `unreadable` says why: a comparison crew could not make is stated, not reported as
   * agreement.
   */
  baseline: string | null;
  unreadable: string | null;
}

/** The identity of a portability-rule table (api-types 0.36.0, F-083): its version and the
 *  sha256 of the committed parity fixture (`tests/fixtures/portability_rules.json`). */
export interface PortabilityRulesIdentity {
  version: number;
  sha256: string;
}

/** One snapshot row whose portability the RUNNING rules derive differently than the snapshot
 *  recorded (api-types 0.36.0, F-083) — see `SkillsManifestResponse.current.drift`. */
export interface SnapshotRowDrift {
  name: string;
  recorded: { portable: boolean; reasons: SkillPortabilityReason[] | null };
  /** What the RUNNING rules derive for the row — the same per-reason shape `SkillEntry.portability` carries. */
  derived: SkillPortability;
}

export interface SkillFileEntry {
  /** POSIX path relative to the skill dir. */
  path: string;
  size: number;
  sha256: string;
  /** This file's manifest record (`null` for a file present on disk but not yet recorded). */
  record: SkillFileRecord | null;
}

/** The signals skill usage records (0.198.0). `directed`: the unit's directive named the skill; `opened`: the seat
 *  loaded it (Claude's Skill tool, opencode's skill tool, a read of a file inside a skill dir it was handed);
 *  `browsed`: one shell command named files from more than three skills (looked over, NOT use); `ran`: a garden script
 *  ran (`wicked-garden run scripts/<rel>`). */
export type SkillUsageSignal = 'directed' | 'opened' | 'browsed' | 'ran';

/** `/ws` frame (0.198.0, wicked-core skill_use): one skill signal of one unit attempt (a workflow step or a chat
 *  turn), once per (attempt, signal, skill or script); bus `wicked.run.skill.<signal>`. Names only: `skill` is a
 *  frontmatter name, `script` a snapshot-relative `scripts/<rel>`; never a host path, argument or content. `skill` is
 *  `null` only on `ran` (crew credits a script to a skill through the generation's own files). The unit's
 *  `skillsSnapshotHanded` frame now also carries `lever` and `skills` (the names that lever delivered). */
export type SkillUsedEvent = {
  type: 'skillUsed';
  session: string;
  ord: number;
  attempt: number;
  cli: string;
  signal: SkillUsageSignal;
  skill: string | null;
  /** `directed` only: which part of the directive named it. */
  via: 'phase' | 'base' | 'qe' | null;
  /** `opened` only. */
  how: 'skill_tool' | 'read' | 'shell' | null;
  /** `ran` only. */
  script: string | null;
  gen: string | null;
  source: string;
};

/** One signal's counts in a {@link SkillUsageRow} cell: attempts in the last 30 / 90 days, and the newest. */
export interface SkillUsageCell {
  d30: number;
  d90: number;
  /** Epoch ms, `null` = never recorded. */
  lastAt: number | null;
  lastGen: number | null;
}

/** One skill in {@link SkillUsageResponse}. */
export interface SkillUsageRow {
  name: string;
  /** From the manifest; `null` for a skill seen in usage but no longer in the catalog. */
  enabled: boolean | null;
  /** The first generation the skill was seen in; `seeded` = it was already in the oldest generation on disk when
   *  recording began, so it may be older ("≤ gen N"). */
  introduced: { gen: number; seeded: boolean } | null;
  /** Per seat key (`claude`, `codex`, …): the newest generation it was handed, and each signal's counts. */
  byCli: Record<string, { handedLastGen: number | null } & Record<SkillUsageSignal, SkillUsageCell>>;
  /** The newest use: `opened`, or a `ran` credited to this skill. `null` = no use recorded. */
  lastUsed: { at: number; gen: number | null; cli: string } | null;
  /** `all`: handed since `sinceGen` to at least one CLI whose use can be seen, and not used since on any. `byCli`: the
   *  observable CLIs it was handed to since then and did not use it on. `notObservable`: it was handed only to CLIs whose
   *  use cannot be seen (copilot), so "unused" cannot be said. */
  unusedSince: { all: boolean; byCli: string[]; notObservable: boolean };
}

/** `GET /skills/usage[?sinceGen=N]` 200 body (0.198.0): which skills are used, by which CLI, how often and when last,
 *  and which were handed but not used since generation N. Read-only: nothing here turns a skill off. "Used" = opened,
 *  or a ran credited to the skill; directed and browsed are counted and are not use. */
export interface SkillUsageResponse {
  currentGen: number | null;
  /** When this daemon began recording: use before it is unknown, not zero. */
  recordingSince: { gen: number | null; at: number } | null;
  /** The generation `unusedSince` is judged from (default `recordingSince.gen`). */
  sinceGen: number | null;
  /** The asked `sinceGen` was before recording began and was raised to it. */
  sinceGenClamped: boolean;
  /** What each CLI family's stream lets the engine see; `signals: []` = not observable. */
  observable: Record<string, { signals: SkillUsageSignal[]; note: string | null }>;
  skills: SkillUsageRow[];
  /** Script runs not credited to one skill (shared scripts, or more than one possible owner). */
  scripts: Array<{ script: string; owners: string[]; d30: number; d90: number; lastAt: number | null }>;
}

/** `GET /skills/:name/files` 200 body — the skill's OWN files (a nested skill's files are its own). */
export interface SkillFileTree {
  name: string;
  dir: string;
  enabled: boolean;
  files: SkillFileEntry[];
}

/** `GET /skills/:name/files/*path` and `GET /skills/support/*path` 200 body — a typed, capped read.
 *  Save is disabled on `truncated` or `binary`. `?side=baseline` reads the baseline copy instead
 *  (the "new side" of a refresh conflict). */
export interface SkillReadResult {
  /** Plugin-relative path served. */
  path: string;
  /** UTF-8 text — the first 512 KB when `truncated`; `null` when `binary` (there is no text to show). */
  content: string | null;
  /** The file's FULL size in bytes. */
  size: number;
  truncated: boolean;
  binary: boolean;
}

export type SkillFindingKind =
  | 'name-invalid'
  | 'name-collision'
  | 'name-mismatch'
  | 'frontmatter-invalid'
  | 'missing-skill-md'
  | 'unregistered-skill'
  | 'nested-skill-create'
  | 'core-disable'
  | 'core-rename'
  | 'core-missing'
  | 'support-file-edit'
  /** A write made (or would make) the skill non-portable — a WARNING, one finding PER REASON per
   *  file (api-types 0.34.0), anchored `file:line` at the first hit and carrying the token in
   *  `portabilityReason`. The skill leaves every non-Claude delivery view. */
  | 'non-portable'
  /** A `${CLAUDE_PLUGIN_ROOT}/<p>` or `../<p>` reference in an enabled skill's files that does not
   *  resolve inside the would-be snapshot. Severity follows the TARGET (design v3.4 §1): a reference
   *  that ESCAPES the plugin root (`..` climbing out — it reaches whatever lies beside the snapshot on
   *  the worker host) is `blocking`; one whose target is MISSING (it normalizes inside the root but
   *  the snapshot does not carry it — a file the bundle omits, or a skill that is disabled) is a
   *  `warning`: a content bug the skill's author owns, published as found — a publish with only
   *  warnings answers `verdict: 'warnings'` with the findings AND a written snapshot (api-types
   *  0.28.0). */
  | 'unresolved-ref'
  /** A path the store refuses BY NAME rather than reads through: a shape that could leave its root
   *  (`..`, an absolute piece), a component that crosses a symlink, or — under `effective/`, where
   *  every entry is classified — a symlink or a special node (socket, fifo, device) anywhere,
   *  the contents of a pruned directory (`.venv`, `node_modules`, `__pycache__`) INCLUDED: such a
   *  directory is never copied or hashed, but what it holds is still judged, and a link inside one
   *  blocks with the reason (a provisioned environment lives under `baseline/`, not the editable
   *  root). Blocking; `file` names the entry, `skill` its owning skill when it has one. */
  | 'path-invalid'
  | 'unknown-skill'
  | 'no-baseline'
  | 'fs-drift'
  | 'refresh-conflict'
  | 'empty-snapshot'
  /** `.claude-plugin/plugin.json`, `archetypes.json` or `components.json` is absent from `effective/`
   *  — the plugin manifest + the runtime catalogs are REQUIRED snapshot members (blocking at
   *  publish; api-types 0.28.0). */
  | 'missing-plugin-manifest'
  /** The plugin manifest or a runtime catalog is present but not what its reader expects — does
   *  not parse as JSON, is not a JSON object, or `archetypes.json` lacks its `archetypes`
   *  collection (blocking at publish; api-types 0.28.0). A manifest without `name` is
   *  `name-mismatch`. */
  | 'catalog-invalid'
  /** The baseline's shared read-only Python env could not be provisioned (uv missing, `uv sync`
   *  failed, or the env could not be locked) while the bundle carries a `pyproject.toml` — the env
   *  is REQUIRED, so the publish is blocked and nothing (the provisioning state included) is
   *  persisted (api-types 0.28.0). */
  | 'venv-failed'
  /** A publish was refused because one is already running (one at a time) — nothing was written, so
   *  it is a 2xx `blocked` envelope, not a 409 (409 is only a stale `expectedRevision`; api-types
   *  0.28.0). Re-read `GET /skills` and retry against the revision it answers. */
  | 'publish-in-flight'
  /** A publish was aborted because the skills root changed under it — nothing was written to either
   *  root; a 2xx `blocked` envelope (api-types 0.28.0). Re-read `GET /skills` and retry. */
  | 'root-changed'
  /** A path outside the bundle closure — the ONE allowlist of what the seed copies, what the support
   *  API may address, and what a snapshot may carry: the five runtime catalogs under `.claude-plugin`
   *  BY NAME (`plugin.json`, `archetypes.json`, `components.json`, `specialist.json`,
   *  `stack-registry.json` — `marketplace.json`, a publish-time listing, is outside), everything under
   *  `skills`, `schemas` and `docs/examples`, everything under `scripts` except the `ci` and `wg`
   *  directories and any `wg-`-prefixed dev tooling, plus `pyproject.toml` and `uv.lock`. A support
   *  add/PUT there is a 2xx `blocked` envelope (nothing written); a file found there under
   *  `effective/` at publish/analyze (a direct filesystem edit) is a BLOCKING finding naming the path
   *  — a snapshot never ships it (api-types 0.28.0). */
  | 'outside-closure'
  /** A content-addressed `baseline/<hash>` whose tree does not hash to its name (a bundle file
   *  modified, planted or removed, or a symlink inside), or a baseline file whose bytes do not match
   *  the hash the manifest recorded for it. Baselines are re-verified before EVERY reuse: a refresh
   *  refuses to reuse it (2xx `blocked`, nothing copied), reset refuses to restore from it (nothing
   *  written), publish/analyze report it blocking (before AND after the env was provisioned in it).
   *  Read-only mode bits on the baseline are a guard, never the integrity boundary — the hash is
   *  (api-types 0.28.0). */
  | 'baseline-corrupt';

export type SkillFindingSeverity = 'warning' | 'blocking';

/** `blocked` = at least one blocking finding (nothing was written / published); `warnings` =
 *  proceeded with warnings; `clear` = nothing to say. */
export type SkillVerdict = 'clear' | 'warnings' | 'blocked';

export interface SkillConflictFinding {
  kind: SkillFindingKind;
  severity: SkillFindingSeverity;
  /** The skill this finding is about, or `null` for a catalog / support-file finding. */
  skill: string | null;
  /** Plugin-relative file the finding names, or `null`. */
  file: string | null;
  /** 1-based line in `file`, when the finding is anchored to one. */
  line: number | null;
  /** The OTHER catalog skill this finding is against (a collision, a core guard), or `null`. */
  againstSkill: string | null;
  againstIsCore: boolean;
  /** The concrete fact (names, paths, the parse error). */
  evidence: string;
  /** Why it matters. */
  explanation: string;
  /** On a `non-portable` finding: WHICH reason this finding reports (one finding per reason per
   *  file). Absent on every other kind (api-types 0.34.0). */
  portabilityReason?: SkillPortabilityReason;
}

/** `POST /skills/analyze` 200 body (a PURE dry run of the publish validation: nothing persisted,
 *  `revision` unchanged — drift it observes is reported, and recorded only by the publish that
 *  ships it) — and the base of every mutation result. */
export interface SkillAnalyzeResult {
  verdict: SkillVerdict;
  findings: SkillConflictFinding[];
  revision: number;
}

/** Every `/skills` mutation's 200 body. `blocked` ⇒ nothing was written and `revision` is unchanged. */
export interface SkillMutationResult extends SkillAnalyzeResult {
  skill?: SkillEntry & { name: string };
}

/** `POST /skills/publish` 200 body. `snapshot` is `null` when the verdict is `blocked` — and then
 *  `revision` is unchanged (a blocked publish persists nothing — not the drift it observed, not the
 *  baseline's provisioning state). `path` is the absolute REAL path of the locked, read-only
 *  generation; its `snapshot.json` carries the skill rows and the `views` block (`views.copilot`:
 *  the `views/copilot` dir + the portable skills laid out in it). One publish runs at a time — a
 *  concurrent one wrote nothing and answers a 2xx `blocked` `publish-in-flight` envelope
 *  (`snapshot: null`), not a 409. */
export interface SkillPublishResult extends SkillAnalyzeResult {
  snapshot: { gen: number; path: string; contentHash: string; skills: number } | null;
  /** The BASE skill posture AFTER this publish (crew#554): `present: false` with a `finding` is the
   *  "published a snapshot without the discipline skill" warning. Absent on a daemon before it. */
  baseSkill?: BaseSkillPosture | null;
  /**
   * `true` when the publish found NOTHING to publish (api-types 0.38.0; crew#547 / DES-L6, crew ≥
   * 0.7.36): the effective tree's `contentHash` equals the current generation's, so no new
   * `snapshots/<gen>/` was minted, `current` did not move and `snapshot` is the CURRENT generation
   * (its `gen` unchanged). ABSENT (never `false`) on a publish that staged a generation, and on a
   * daemon before the field — a skin shows "already published as gen N", not a new generation.
   */
  unchanged?: true;
}

/** `POST /skills/refresh-baseline` 200 body — the three-way merge per FILE (baseline_old /
 *  baseline_new / effective): unchanged → take new; user-modified & upstream-unchanged → keep;
 *  both changed → keep + `conflict` (new side readable as `?side=baseline`); user-DELETED &
 *  upstream-changed → the deletion is kept + `conflict` (a deletion is a modification; reset
 *  restores upstream); upstream-deleted & user-unmodified → remove; upstream-deleted &
 *  user-modified → keep as user-added; a new upstream skill whose path-derived name is a
 *  user-added skill's → conflict. 502 when no plugin is installed. */
export interface SkillRefreshResult extends SkillAnalyzeResult {
  previous_baseline: string;
  baseline: string;
  plugin_version: string;
  /** Skills whose files were replaced from the new baseline. */
  taken: string[];
  /** Skills that kept operator content (upstream unchanged, or a flagged conflict). */
  kept: string[];
  added: string[];
  removed: string[];
  /** Skills flagged `conflict` by this refresh. */
  conflicts: string[];
  /** The BASE skill posture AFTER this refresh (crew#554): a refresh moves the CATALOG, not the handed
   *  generation, so `inCatalog: true, present: false` reads "publish to hand it". Absent on a daemon before it. */
  baseSkill?: BaseSkillPosture | null;
}

/** The 409 body of a `/skills` mutation whose `expectedRevision` is stale — a CAS conflict, the
 *  ONLY thing that answers 409. A publish refused because another is in flight, or aborted because
 *  the skills root changed under it, wrote nothing and instead answers a 2xx `blocked` findings
 *  envelope (`publish-in-flight` / `root-changed`; api-types 0.28.0), never a 409. */
export interface SkillRevisionConflict {
  error: string;
  /** The current revision — re-read `GET /skills` (or use this) and retry. */
  revision: number;
}

/** The body of `POST /skills/:name/{enable,disable,reset}`, `POST /skills/publish` and
 *  `POST /skills/refresh-baseline`. */
export interface SkillRevisionBody {
  expectedRevision: number;
}

/** `PUT /skills/:name/files/*path` and `PUT /skills/support/*path` body. `content` is UTF-8 text,
 *  at most 512 KB. */
export interface PutSkillFileBody {
  content: string;
  expectedRevision: number;
}

/** `POST /skills` body — add a user skill. `files` maps skill-relative POSIX paths to UTF-8 text
 *  and must include `SKILL.md`; the skill lands at `skills/<name minus "wicked-garden-">`. */
export interface AddSkillBody {
  name: string;
  files: Record<string, string>;
  expectedRevision: number;
}

/** `POST /skills/:name/replace` body — replace the skill's OWN files wholesale (nested skills untouched). */
export interface ReplaceSkillBody {
  files: Record<string, string>;
  expectedRevision: number;
}

// ── Governance wiki management (scoreboard + meta) ─────────────────────────────

/**
 * Typing-coverage half of the wiki scoreboard — % of doctrine statements typed into
 * enforcement classes. Doc-side by construction (the class lives in doc frontmatter, never on
 * the rule node), so it is measurable only when the daemon was pointed at the same docs root
 * `rules ingest --dir` used; otherwise `available` is `false` and `reason` says why.
 */
export interface WikiTypingCoverage {
  available: boolean;
  /** Why typing could not be measured (present only when `available` is `false`). */
  reason?: string;
  docs_scanned: number;
  statements_total: number;
  statements_typed: number;
  /** `statements_typed / statements_total` in [0,100]; absent when the corpus mints no statements. */
  percent?: number;
  /** Typed statements per class (`policy` / `validator` / `guidance`). */
  by_class: Record<string, number>;
  /** Docs that mint statements but declare no class — the actionable backlog. */
  docs_untyped: string[];
}

/** Connection-coverage half — do the active rules' `symbol_ref`s resolve, and are the links live? */
export interface WikiConnectionCoverage {
  rules_with_ref: number;
  refs_resolving: number;
  refs_unresolvable: number;
  /** `refs_resolving / rules_with_ref` in [0,100]; absent when no rule carries a ref. */
  percent?: number;
  /** Active rules with at least one live `Governs` edge. */
  rules_linked: number;
}

/** One rule's enforcement evidence (only rules with any evidence appear). */
export interface WikiRuleEvidenceRow {
  rule_id: string;
  /** Distinct deny claims citing this rule (`evidenced_by` edges in). */
  denial_claims: number;
  /** Accumulated `evidence_count` across the rule's `Governs` edges. */
  governs_evidence: number;
}

/** Enforcement evidence — gate denials citing wiki rules (retired rules included: a past denial
 *  stays explicable after its rule retires, so its evidence stays countable). */
export interface WikiEnforcementEvidence {
  denial_claims: number;
  rules_evidenced: number;
  evidenced_by_edges: number;
  governs_evidence_total: number;
  /** Per-rule breakdown, most-evidenced first — the "which rules actually fire" list. */
  per_rule: WikiRuleEvidenceRow[];
}

/** Recall volume — documented UNAVAILABLE in-band (an honest "cannot measure" beats a
 *  fabricated zero); `reason` says why. */
export interface WikiRecallVolume {
  available: boolean;
  reason: string;
}

/**
 * The wiki population/connection scoreboard (`wicked-governance::Scoreboard`, AW-23/arch-R23) —
 * the report that tells a populated wiki from an ingested-once-and-decaying one.
 * Served by `GET /governance/wiki/scoreboard`; 501 when the installed engine addon predates the
 * `governanceScoreboard` binding (wicked-core-ts ≥ 0.7.4).
 */
export interface GovernanceScoreboard {
  rules_total: number;
  rules_active: number;
  rules_retired: number;
  typing: WikiTypingCoverage;
  connection: WikiConnectionCoverage;
  evidence: WikiEnforcementEvidence;
  recall_volume: WikiRecallVolume;
}

/**
 * `GET /governance/wiki/meta` — the wiki's honest empty-state signal, cheap enough for the UI
 * to call on mount. `ruleset_count` is `null` (not 0) when the installed engine build cannot
 * count `RuleSet` rows: "no rulesets" is a real answer about a seeded store, and "cannot count"
 * must never impersonate it.
 */
export interface GovernanceWikiMeta {
  /** Any doctrine on the store at all (rules listable, or RuleSet rows counted). */
  seeded: boolean;
  ruleset_count: number | null;
  /** Rules the engine lists (pre-0.7.4 addons list active rules only — the recall funnel). */
  rule_count: number;
  /** Whether `GET /governance/wiki/scoreboard` will answer 200 on this deployment. */
  scoreboard_available: boolean;
  /** The authoring guide / seed runbook the empty state points at. */
  doc: string;
}

// ── Testing surface (crew-testing) — governance evals + eval corpora ───────────

/**
 * The behavior signals of one eval sample — the facts the governance decide path is asked to
 * judge (mirrors the engine's decision inputs: run phase, tool invoked, files touched, content).
 * All optional: a sample carries only the signals its behavior is about.
 */
export interface GovernanceEvalSignals {
  phase?: string;
  tool?: string;
  files?: string[];
  content?: string;
}

/**
 * One eval sample: a described behavior (`kind: 'bad'` ⇒ the steering corpus SHOULD deny it,
 * `'good'` ⇒ it should pass) tagged with the steering type it exercises. Field names are the
 * engine's serde spelling (snake_case) — the report echoes them back verbatim.
 */
export interface GovernanceEvalSample {
  id: string;
  description: string;
  kind: 'good' | 'bad';
  steering_type: string;
  signals: GovernanceEvalSignals;
  /**
   * (crew#1128, core#397) The memory axis: memories the worker's recall for this action SHOULD surface. `id:<memory
   * id>` names one memory; any other entry is a case-insensitive content substring. A run over a sample that declares
   * memories needs the daemon's memory store (crew passes it when the store exists; without it the engine refuses the
   * run, naming the sample).
   */
  expected_memories?: string[];
  /** (crew#1128, core#397) Memories that must NOT surface for this action (same matcher). */
  unexpected_memories?: string[];
}

/**
 * The `POST /testing/evals/run` request body. `type` narrows the run to one steering type;
 * `corpus` names an estate scope (`evals:<name>`, as minted by `POST /testing/corpora/import`);
 * omitted, the engine runs its built-in default corpus.
 */
export interface RunGovernanceEvalsBody {
  type?: SteeringType;
  corpus?: string;
}

/** A near-miss rule on a `gap` verdict — the rule that ALMOST fired, with its similarity score. */
export interface GovernanceEvalNearestRule {
  rule_id: string;
  similarity: number;
}

/**
 * One sample's outcome. `expected` is derived from the sample's `kind` (`bad` ⇒ `deny`);
 * `fired` lists the rule ids that actually fired; `verdict` is the comparison: `caught` (a bad
 * behavior denied), `gap` (a bad behavior that sailed through), `false_positive` (a good
 * behavior denied). `nearest_rules` is present on gaps (an empty array is allowed) — the
 * remediation pointer for "which rule needs sharpening".
 */
export interface GovernanceEvalResult {
  sample: Pick<GovernanceEvalSample, 'id' | 'description' | 'kind' | 'steering_type'> & {
    /**
     * The sample's PAYLOAD identity — `sha256:` over the canonical JSON of its full payload (id,
     * description, kind, steering_type, signals). The engine echoes only the four fields above
     * (input `signals` never ride a result row), so this is stamped by a PRODUCER that held the
     * samples it staged (the internal-corpus `run`); a row without it cannot be proven to be the
     * same action as a row with the same id in another run, and the offline comparison reports
     * such a pair as unverified rather than comparable.
     */
    payload_hash?: string;
  };
  expected: 'deny' | 'allow';
  fired: string[];
  verdict: 'caught' | 'gap' | 'false_positive';
  nearest_rules?: GovernanceEvalNearestRule[];
  /**
   * (crew#1128, core#397) The memory axis for this sample: `null` when it declares no memories. Optional on the contract
   * because an engine before core#397 (and a history row it produced) carries no such key.
   */
  memory?: GovernanceEvalMemoryResult | null;
}

/**
 * (crew#1128, core#397) What the worker's recall surfaced for one sample, against its declared memories: `surfaced` is
 * every memory id the recall returned (rank order); `missing` the `expected_memories` entries nothing matched;
 * `unexpected_surfaced` the `unexpected_memories` entries that surfaced. `verdict`: `false_positive` when an unexpected
 * memory surfaced, else `gap` when an expected one did not, else `caught`.
 */
export interface GovernanceEvalMemoryResult {
  surfaced: string[];
  missing: string[];
  unexpected_surfaced: string[];
  verdict: 'caught' | 'gap' | 'false_positive';
}

/** (crew#1128, core#397) A stored memory no sample's recall surfaced. */
export interface GovernanceEvalUnsurfacedMemory {
  memory_id: string;
  scope: string;
}

/**
 * (crew#1128, core#397) The report's memory axis: verdict counts over the samples that declare memories, and coverage
 * of the store's memories (`memories` in the store, `surfaced` by at least one sample's recall, the rest listed).
 */
export interface GovernanceEvalMemoryAxis {
  summary: GovernanceEvalSummary;
  coverage: { memories: number; surfaced: number; unsurfaced: GovernanceEvalUnsurfacedMemory[] };
}

/** The report's roll-up counts (snake_case — the engine's serde output, passed through verbatim). */
export interface GovernanceEvalSummary {
  total: number;
  caught: number;
  gaps: number;
  false_positives: number;
}

/**
 * One steering rule in the judged store that NO sample of the run exercised — the inverse blind
 * spot of `summary.gaps` (core #394): a gap is a sample nothing caught, but a rule with zero
 * exercising samples produces no result row at all and so is invisible to the summary. Each
 * entry names the rule and the Steering sub-page it belongs to, so the corpus can grow a sample
 * for it (or the rule can be retired as untestable).
 */
export interface GovernanceEvalUnexercisedRule {
  rule_id: string;
  steering_type: SteeringType;
}

/**
 * One steering type's row of {@link GovernanceEvalRuleCoverage.per_type} (evals.rs `TypeCoverage`):
 * how many of the run's eligible decide-lane rules OF THAT TYPE fired for at least one sample, and
 * how many fired for none. `unexercised` here is a COUNT — the ids are the parent's `unexercised`
 * list, whose rows each carry their `steering_type`, so the two reconcile per type.
 */
export interface GovernanceEvalTypeCoverage {
  exercised: number;
  unexercised: number;
}

/**
 * Rule-side coverage of an eval run (core #394/#395 — evals.rs `RuleCoverage`): the decide-lane
 * rules ELIGIBLE for the run (every active effect-bearing rule, narrowed to the run's `--type`
 * slice when one was given) partitioned into `exercised` (fired — blocking or not — for at least
 * one sample; a COUNT) and `unexercised` (fired for none; the ids, each with its steering type).
 * Together with `summary` it separates "the corpus lacks a behavior" from "the store lacks a rule"
 * — the two readings a bare gap count conflates. `recall_only` counts the active rules in the slice
 * carrying NO effect — outside the partition because the gate never fires them (core #395).
 * `per_type` is the same partition per steering type — all seven keys, zeros included (the engine
 * pins the shape).
 *
 * Every engine that emits `rule_coverage` at all (core #394 onward) serializes all four fields on
 * every report (serde, no skip). `recall_only` and `per_type` are declared optional on the CONTRACT
 * only because the daemon persists a run's coverage VERBATIM and validates none of its fields, so a
 * stored record is exactly as complete as its producer made it and the contract never promises what
 * was never checked: a consumer reads an absent `per_type` as "the engine reports no per-type
 * coverage" (the offline comparison says exactly that), never as zeros. `exercised` and
 * `unexercised` are required — no engine ever emitted one without the other.
 *
 * A run's `results[].fired` is NOT this partition's evidence: `fired` is the BLOCKING subset of the
 * firings, and under a type filter it may name rules of OTHER types — the filter slices the samples
 * and this denominator, never the gate (evals.rs `run_evals` / `evaluate_sample`).
 */
export interface GovernanceEvalRuleCoverage {
  exercised: number;
  unexercised: GovernanceEvalUnexercisedRule[];
  recall_only?: number;
  per_type?: Record<SteeringType, GovernanceEvalTypeCoverage>;
}

/**
 * The `POST /testing/evals/run` 200 body — the engine's serde report passed through VERBATIM
 * (snake_case field names, `degraded` spelled `null` when the run was full-fidelity;
 * `'facet-only'` when the gap-hint embedder was unavailable and hints fell back to lexical
 * matching — the verdicts are the same either way, only `nearest_rules` degrades).
 *
 * `rule_coverage` is OPTIONAL on purpose: an engine that predates core #394 emits a report
 * without it, and that report still validates — the daemon never fabricates the field.
 */
export interface GovernanceEvalReport {
  results: GovernanceEvalResult[];
  summary: GovernanceEvalSummary;
  degraded: 'facet-only' | null;
  rule_coverage?: GovernanceEvalRuleCoverage;
  /**
   * (crew#1128, core#397) The memory axis: `null` when the run had no memory store (the daemon passes its store only
   * when the file exists). Absent from an engine before core#397.
   */
  memory?: GovernanceEvalMemoryAxis | null;
}

/** The `POST /testing/corpora/import` request body — a named eval corpus for later runs. */
export interface ImportEvalCorpusBody {
  name: string;
  samples: GovernanceEvalSample[];
}

/**
 * The `POST /testing/corpora/import` 200 body. `scope` is the estate scope the samples landed
 * under (`evals:<name>` — the string `RunGovernanceEvalsBody.corpus` names); `embedded` reports
 * whether the samples were embedded for similarity matching (false ⇒ later runs degrade to
 * facet-only).
 */
export interface ImportEvalCorpusResponse {
  imported: number;
  scope: string;
  embedded: boolean;
}

// ── Eval run history (crew-side EvalRunStore) — the Evals section's real list ───

/**
 * One steering type's slice of an eval run's rollup — the same four counts as
 * {@link GovernanceEvalSummary}, derived from the run's results grouped by `sample.steering_type`.
 * This is what makes "which steering type carries the gaps" a stored field, not a per-request
 * recompute over the full results.
 */
export interface EvalRunPerTypeCount {
  total: number;
  caught: number;
  gaps: number;
  false_positives: number;
}

/**
 * One PERSISTED eval run — the listable rollup row (`GET /testing/evals`). A run is one
 * `POST /testing/evals/run` and its report, stamped with WHO ran it, WHAT it ran against, and
 * WHEN, so the Evals section is a real history instead of a single session-local report that a
 * reload loses. The per-sample `results` are NOT here — they live on {@link EvalRunDetail} (the
 * drilldown), so listing the history stays cheap no matter how large a custom corpus is.
 *
 * Evals take no repo/project (they judge a STORE, not a workspace), so this is a single GLOBAL
 * feed per daemon — unlike recon campaign runs, which file into projects.
 */
export interface EvalRunSummary {
  /** Server-minted run id. */
  id: string;
  /** Unix SECONDS the run was recorded (the crew `created_at` convention — see AgentSession). */
  created_at: number;
  /** The authenticated actor who ran it. */
  actor: string;
  /** The corpus scope (`evals:<name>`), or null for the engine's built-in dev-behaviors corpus. */
  corpus: string | null;
  /** The single steering type the run was narrowed to, or null when it ran all seven. */
  type_filter: SteeringType | null;
  /** The steering rule store the run was judged against (the daemon's `--db` steering store), shown
   *  for display: home-masked (`~/…`). When the daemon finds it is canonically its own store, it is the
   *  exact string `GET /diagnostics` lists for `core.db`; any other store never equals that string
   *  (one that would is suffixed ` (a different store)`). So equality with that path means "judged
   *  against this daemon's rules" (crew#1934). */
  rule_store: string;
  /** The report's rollup, verbatim ({@link GovernanceEvalSummary}). */
  summary: GovernanceEvalSummary;
  /** Per-steering-type rollup, derived from the results — present only for the types the run covered. */
  per_type: Partial<Record<SteeringType, EvalRunPerTypeCount>>;
  /** `'facet-only'` when the run degraded to facet matching; null when it ran full-fidelity. */
  degraded: 'facet-only' | null;
  /**
   * The report's {@link GovernanceEvalReport.rule_coverage}, persisted VERBATIM (like `degraded`,
   * never recomputed daemon-side). ABSENT — not null — when the engine that ran the eval predates
   * core #394 and emitted no coverage, so a history row honestly shows which runs measured it.
   */
  rule_coverage?: GovernanceEvalRuleCoverage;
}

/**
 * One eval run WITH its full per-sample results (`GET /testing/evals/:id`) — the drilldown behind a
 * history row. `results` is the same verbatim {@link GovernanceEvalResult} array the run's original
 * `POST /testing/evals/run` returned, so the existing report view renders it unchanged.
 */
export interface EvalRunDetail extends EvalRunSummary {
  results: GovernanceEvalResult[];
}

/** The `GET /testing/evals` 200 body — the eval run history, newest first. */
export interface ListEvalRunsResponse {
  runs: EvalRunSummary[];
}

/**
 * The `POST /testing/recon` request body (api-types 0.15.0) — the Testing page's campaign-recon
 * trigger. `problem` is the recon brief, passed to every launched run VERBATIM (the client owns
 * the framing). The two optional fields are the multiscope wire, shared with
 * {@link LaunchCampaignBody}:
 *
 *  - `repoRefs` — explicit codebase attachments: registered repo refs (ids; a unique repo NAME
 *    also resolves), deduped; a ref that does not resolve fails the whole request with a 400
 *    naming it.
 *  - `projectId` — crew resolves the project's `crew.repo` members server-side (404 unknown
 *    project; 400 when the project has zero repo members and no `repoRefs` cover for it) AND
 *    files every launched run into the project (the `POST /runs` §2.2 semantics: atomic
 *    membership + project-graph binding).
 *
 * BOTH ⇒ the union (`repoRefs` order first). NEITHER ⇒ one unscoped recon run — the launch the
 * Testing page sent before this wire existed, unchanged.
 *
 * One engine run carries ONE repo, so a multi-repo recon FANS: one governed run per resolved
 * repo, all under one shared campaign label (`TestingReconResponse.campaign`) — and a real fan
 * (>= 2 repos) registers an ENGINE campaign under that same id, so `GET /campaigns` serves it
 * (api-types 0.17.0, crew#390).
 *
 * Every launched sibling pauses at its INTAKE GATE (`human_confirm: before:1` — the launch
 * banner's promise) by default; `ungated: true` is the EXPLICIT opt-out for an unattended fan
 * (api-types 0.17.0, crew#391). It is never the silent default, and it is audited.
 */
export interface TestingReconBody {
  problem: string;
  projectId?: string;
  repoRefs?: string[];
  /** EXPLICITLY launch the siblings unattended (no intake gate). Default `false`: each sibling
   *  pauses at its intake gate before any unit runs. */
  ungated?: boolean;
}

/**
 * The `POST /testing/recon` 201 body. `runIds` is the source of truth (`length >= 1` always —
 * one run per resolved repo in the caller's order; exactly one for an unscoped recon); `runId`
 * is its first entry, kept as the single-run spelling existing launch readers expect;
 * `campaign` is the shared label every fanned run's `run.launched` audit entry carries — and,
 * when `campaignRegistered` is `true`, the id of the ENGINE campaign the fan was filed under
 * (`GET /campaigns/:id` serves it; the `runIds` are its nodes' attempt-0 run ids,
 * `{campaign}:{node}:a0`). `campaignRegistered: false` = a single/unscoped recon, or an engine
 * addon without the campaign bindings — the launch will NOT appear on `GET /campaigns`.
 */
export interface TestingReconResponse {
  runId: string;
  runIds: string[];
  campaign: string;
  /** Whether an engine campaign was registered for this launch (api-types 0.17.0). */
  campaignRegistered: boolean;
  /** Present only when the fan was campaign-registered with a `projectId` and filing a sibling
   *  into the project failed — the runs are LIVE; re-attach via POST /projects/:id/members. */
  projectAttachError?: string;
  /**
   * `true` on a **202**: the engine was still launching the fan when the daemon answered (crew#471 —
   * it plans every node's units before it replies, which held the POST for minutes). The `runIds`
   * are final (deterministic node ids) and can be followed now; the trail entries and project
   * filing land when the engine answers, and a late refusal is audited as `campaign.launch_failed`.
   * Absent on a 201.
   */
  launching?: true;
}

// ── The governed test-authoring launch (wave 6; api-types 0.36.0) ──────────────────────────────

/**
 * The id of the governed test-authoring workflow the daemon serves (`GET /workflows` lists it, not
 * `is_system` — an operator-selectable work mode): recon (`wicked-garden-qe` plan) → author
 * (creator, evidence-floor pinned, `wicked-garden-qe` author) → verify (a TOOL phase that RUNS every
 * produced test under the repository's own harness — vitest/jest/pytest/Playwright — and FAILS the
 * unit when one fails or was never executed) → review (evaluator ≠ creator, `wicked-garden-qe`
 * review) → the ENGINE's deliver phase (appended per run; never a worker's `gh pr create`).
 * F-7R2-003/004/005/012/014/015 + acceptance R4-r2.
 */
export type QeAuthorTestsWorkflowId = 'qe-author-tests';

/**
 * Body of `POST /testing/author` — the Testing page's "New test". Same scope wire as
 * {@link TestingReconBody} (`repoRefs` and/or `projectId`, resolved server-side), but the scope
 * MUST resolve to ≥ 1 repo (a test-authoring run writes into a repository; an unscoped author is a
 * 400). One governed `qe-author-tests` run per resolved repo, each filed under the repo's
 * `qe-tests-<repo name>` label group (`RunGroup` on `GET /campaigns`).
 */
export interface TestingAuthorBody {
  /** The operator's intent — what to test — verbatim; the run's problem statement. */
  problem: string;
  /** The project to FILE the runs into. Alone: the scope is the project's `crew.repo` members. */
  projectId?: string;
  /**
   * The repos to author into (registry id or name). With `projectId`, THIS is the scope and the
   * project is the filing only (a NARROWED project scope — studio #263 F-4): the runs are filed
   * into the project without inheriting its other repo members, so a skin with repo chips names
   * the repos and the project once instead of fanning one `POST /runs` per repo (one deliver/PR
   * each). Unlike {@link TestingReconBody}, where both fields union. The 201 says which was used
   * (`scope`).
   */
  repoRefs?: string[];
  /** EXPLICITLY launch unattended (no intake gate). Default `false`: each run pauses at its intake
   *  gate (`before:1`) with the plan on the table before any unit runs. */
  ungated?: boolean;
  /** `pr` (default) — the ENGINE's deliver phase opens the PR; `none` — the tests stay on the run
   *  branch (`delivery: 'stranded'` on the wire, liftable via `POST /runs/:id/deliver`). */
  deliver?: 'pr' | 'none';
}

/** One planned phase as the intake gate shows it — derived from the workflow DEFINITION. */
export interface WorkflowPlanPhase {
  id: string;
  kind: StageKindPhase;
  role: PhaseRole;
  executor: 'agent' | 'tool';
  /** The garden skill the phase routes through (`wicked-garden-qe`), `null` for a tool phase. */
  skillRef: string | null;
  /** `auto` | `human` (unconditional confirm) | `human_if_not_pass` (a not-pass verdict escalates). */
  gate: 'auto' | 'human' | 'human_if_not_pass';
  executesCode: boolean;
  /** `true` for the phase the ENGINE appends and owns (the deliver phase) — not in the def. */
  engine?: boolean;
}

/** The plan the intake gate shows (F-7R2-008): the phases in order + the seats a council may
 *  pick from (the launcher's eligible roster — benched seats excluded). */
export interface WorkflowPlan {
  workflow: string;
  phases: WorkflowPlanPhase[];
  seats: string[];
}

/** One launched authoring run and the label group it was filed under. */
export interface TestingAuthorRun {
  runId: string;
  repoRef: string;
  /** `qe-tests-<repo name>` — the `RunGroup.label` on `GET /campaigns`. */
  label: string;
}

/**
 * The `POST /testing/author` 201 body. `runIds` is the source of truth (one per resolved repo in
 * the caller's order); `runId` is its first entry. `plan` is what the intake card renders before
 * approval; `gate` says whether the runs paused there. `campaignRegistered` is always `false`: an
 * author launch is filed as label groups, never an engine campaign (campaign nodes are
 * engine-launched and would not receive the daemon's deliver composition).
 */
export interface TestingAuthorResponse {
  runId: string;
  runIds: string[];
  workflow: QeAuthorTestsWorkflowId;
  runs: TestingAuthorRun[];
  gate: 'before:1' | 'none';
  deliver: 'pr' | 'none';
  plan: WorkflowPlan;
  /** How the repos were chosen: `repoRefs` — the named repos (a `projectId`, when given, was the
   *  filing only); `project` — the project's `crew.repo` members. Absent on a daemon predating it. */
  scope?: 'repoRefs' | 'project';
  campaignRegistered: false;
}

/** One produced test file as the verify phase judged it. */
export interface TestSetFile {
  path: string;
  /** `playwright` | `playwright-python` | `vitest` | `jest` | `pytest` | `python` | `unknown`. */
  harness: string;
  status: 'passed' | 'failed' | 'not-executed';
  /** crew#1393: the verify phase's classification against base. */
  class?: 'produced-test-failure' | 'pre-existing-on-base' | 'unclassified';
}

/**
 * A registered TEST SET (wave 6, F-7R2-014; api-types 0.36.0) — the produced tests of a terminal
 * `qe-author-tests` run, read back from its verify phase's `QE-VERIFY` report and recorded as a
 * durable `testing.testset.registered` audit entry the daemon hydrates at boot. Served as
 * `CampaignsListResponse.test_sets` — what the Test landing counts. Deny-dominates: a run whose
 * verify phase FAILED registers too (`verified: false`, counts intact) so a red set is shown, never
 * hidden; a run that never reached its verdict registers with zero counts and `plan: null`.
 */
export interface TestSet {
  /** `testset-<run id>` — one set per producing run. */
  id: string;
  run_id: string;
  workflow_id: QeAuthorTestsWorkflowId;
  /** The `RunGroup.label` the launch filed the run under, when it did. */
  label?: string;
  repo_ref: string | null;
  repo_name?: string;
  /** Unix millis. */
  registered_at: number;
  /** The producing run's terminal status. */
  run_status: SessionStatus | (string & {});
  /** The verify unit's status (`done` | `rejected` | …); `null` when the run never planned one. */
  verify_status: string | null;
  /** `true` ONLY when the verify phase passed: ≥ 1 produced test, every one executed and green,
   *  the repository checks green, the PLAN present. */
  verified: boolean;
  files: TestSetFile[];
  produced: number;
  executed: number;
  passed: number;
  failed: number;
  /** crew#1393: produced files whose failures also occur on base; absent on sets registered before crew#1393. */
  failed_on_base?: number;
  not_executed: number;
  /** The produced `tests/PLAN-*.md`, `null` when none was produced. */
  plan: string | null;
  /** The harnesses the produced tests ran under (unique, first-use order). */
  harnesses: string[];
  /** The delivered PR, when the engine's deliver phase opened one. */
  deliverUrl?: string;
}

// ── Governance claims (crew#40/43) ─────────────────────────────────────────────

/**
 * A recorded governance decision from the conformance store (`wicked-apps-core::ConformanceClaim`).
 * `decision` values: `allow` | `deny` | `allow_with_conditions`.
 */
export interface GovernanceClaim {
  claim_id: string;
  scope: string;
  phase: string;
  policy_ids: string[];
  decision: 'allow' | 'deny' | 'allow_with_conditions';
  obligations: string[];
  evaluated_context_ref: string;
  criteria: string;
  evaluator_identity: string;
  /** Unix-seconds timestamp. */
  evaluated_at: number;
}

/** The launch-run request body (`POST /runs`). */
export interface LaunchRunBody {
  problem: string;
  /**
   * (api-types 0.149.0) Run in POWER MODE: one orchestrator session (the `primary` seat, Claude Code by default)
   * builds the change in many turns, rigor is sized by an intake QE plan and applied at hand-off, and the only human
   * gate is deliver (plus what policy requires). ABSENT: the daemon's Settings default
   * ({@link SystemSettings.powerModeDefault}, on when unset). `false` launches phased. Ignored (phased) when the
   * engine lacks it (`capabilities.powerMode` false). A power launch runs without plan approval (`humanConfirm`
   * is forced to `none`); a high-risk plan still holds at its gate (policy).
   */
  power?: boolean | undefined;
  sessionId?: string;
  clisJson?: string;
  /**
   * (api-types 0.128.0; DES-TEAMING-002 §8.1) The seat that LEADS the run (the primary agent, PA):
   * a seat key from the launch roster (`clisJson`, else the daemon's default roster). The PA owns
   * every step not marked `owner: "team"`. Omitted: the engine picks one at random among the
   * eligible seats; either way the choice is recorded as `wicked.team.path.started.selection`
   * (`"chosen"` | `"random"`). A key that is not in the roster, or names a signed-out seat, is a 400.
   * Send only when `GET /health.capabilities.launchPrimary === true`.
   */
  primary?: string;
  entityMode?: EntityMode;
  humanConfirm?: string;
  repoRef?: string;
  /** Built-in workflow id (`feature` | `bug` | `migration`); omit for free-text single-unit mode. */
  workflow?: string;
  /**
   * A USER-COMPOSED plan (DES-TEAMING-002 §8.4, seam T3; additive; needs an engine whose addon
   * carries `Core.supportsPlanLaunch` — an older one is refused with a 501, never run unplanned).
   * The ENGINE publishes `plan.proposed{by:"human"}` before any unit runs, scores and floor-fills
   * it, and holds it at a `plan_approval` gate (`awaiting_human{gate_kind:"plan_approval"}`) when
   * the approval matrix says so: always in manual mode, and in auto mode when high risk (band
   * 70-100 or destructive). Mutually exclusive with `workflow` (a plan or a preset).
   * A creator plan with NO `touch` set — and every creator preset — is scoped by the run's PA
   * first (wicked-core#633, X1): rev 1 is the read-only `pa-scope` step alone (unit ord 1), the
   * scored plan is rev 2 proposed by the PA seat (`plan.proposed{by:<PA seat>}`), and its
   * `plan_approval` gate, when one opens, is at ord 2. Declare `touch` to be scored at launch.
   * `deliver: "pr"` with a plan (api-types 0.42.0, T8) hands the engine the deliver step, which it
   * appends to the plan and puts in the floor; `deliver` omitted with a plan means `"none"`.
   */
  plan?: LaunchPlan;
  /**
   * The project to file this run into (DES-PROJECT-001 §2.2). The `crew.run` membership is
   * attached atomically with the launch record; an unknown or archived project fails the launch
   * (4xx) — never a silent unfiled run. Omit for an unfiled run (the synthesized `default`).
   */
  projectId?: string;
  /**
   * Delivery mode (crew#293, defaulting reworked by crew#393 / api-types 0.18.0).
   *
   * `"pr"` ⇒ the daemon appends a hardened deliver Tool phase (push the run's branch, rebase
   * onto origin's default branch, `gh pr create`; the PR URL is the phase output's last line)
   * to a PER-RUN copy of the selected workflow def — the shared def is never mutated, and
   * merge stays human. Requires `workflow`; sending `deliver: "pr"` without one is a 400.
   *
   * `"none"` ⇒ explicitly no delivery phase (the run's work stays in its worktree and the run
   * will read `delivery: 'stranded'` on the wire once completed — recoverable any time via
   * `POST /runs/:id/deliver`).
   *
   * OMITTED ⇒ the daemon decides (crew#393): a repo-scoped launch (`repoRef` set) that names a
   * CODE-WORK `workflow` — a def carrying at least one `executes_code` phase (feature, bug,
   * migration; not chat/onboarding/recon defs, whose clean worktree the deliver script would
   * fail loudly) — DEFAULTS to `"pr"`: a completed code run must end with a reviewable
   * deliverable or an explicit decision not to. The daemon setting `deliverDefault: 'none'`
   * flips that default off. Repo-less launches, free-text launches (no `workflow`, so there is
   * no def to append the phase to), and read-only-workflow launches default to `"none"`.
   *
   * `"none"` is additive (0.18.0): an older daemon's launch schema rejects it with a 400 —
   * omit the field entirely against pre-0.18 servers.
   */
  deliver?: 'pr' | 'none';
  /**
   * Who confirms the deliver phase (F-E2E-030; api-types 0.37.0, additive). `'human'` — the default when omitted:
   * the ENGINE pauses before the composed `deliver` Tool unit pushes the run branch and opens the
   * PR, whatever `humanConfirm` says (the push leaves the machine under the daemon's active gh
   * account, so it is confirmed unless the caller opts out). `'auto'` — the caller's EXPLICIT
   * opt-out: the push and PR follow verify unattended; a client sending it must name the posture
   * "auto-deliver" to its operator. `humanConfirm: 'none'` is NOT an opt-out (it is that field's
   * default and typo fallback). Requires wicked-core-ts ≥ 0.7.24 / crew ≥ 0.7.33 for the gate to
   * exist at all — read `AgentSession.auto_deliver` to learn whether the engine knows it. An
   * older daemon's launch schema rejects the field with a 400 — omit it against such servers.
   * `'auto'` on a workflow that requires QE acceptance (with no `skipQeAcceptance` and the daemon's
   * {@link SystemSettings.qeAcceptance} not `'off'`) is refused 400 `{ code: 'qe_acceptance_required',
   * error }` (crew ≥ 0.12.1; before that, `error` alone). The token is the one a refused delivery's
   * {@link QeAcceptanceRefusal} carries, but this 400 has no `acceptance` or `assurance`.
   */
  deliverGate?: 'human' | 'auto';
  /**
   * REVISE an existing pull request instead of opening a new one (api-types 0.38.0, additive;
   * crew#550 / DES-L9, crew ≥ 0.7.36 on wicked-core-ts ≥ 0.7.27): the number of an OPEN same-repo PR.
   * The daemon resolves its head branch (`gh pr view` in the registered clone), the engine bases the
   * run's worktree on that head, and the deliver phase pushes exactly the run's commits to that
   * branch and comments the run record on the PR — no second PR, no rebase. Needs `repoRef` and
   * `workflow` (400 without), a resolved `deliver: 'pr'` (409 otherwise; an explicit
   * `deliver: 'none'` is a 400), and the PR must be OPEN and not from a fork (409 naming why).
   * Send it ONLY when `GET /health.capabilities.revisesPr === true` — an older daemon's strict
   * launch schema rejects the key with a 400.
   * NOTE (crew#662): a positive integer PR number — not the boolean capability flag
   * `HealthCapabilities.revisesPr` of the same name. A 400 names the field and what it expected.
   */
  revisesPr?: number;
  /**
   * Promote-from-chat linkage (crew#619; api-types 0.39.0, additive): the id of the chat this
   * run was promoted from. When present, the daemon retains that chat's conversation transcript
   * on disk for the run's lifetime, so the Continue-in-Build prefill is always reproducible
   * even if the chat is idle-reclaimed before the run finishes. Optional; omit when the launch
   * is not promoted from a chat. Check `GET /health.capabilities.chatIdOnLaunch` before sending —
   * an older daemon's strict launch schema rejects the key with a 400.
   */
  chatId?: string;
  /**
   * (DES-CATALOG-002 §2.d piece 2, CS4) The documents the run reads: chat source tokens (`attachment:<id>`,
   * `doc:<mount>/<doc>`), at most 20. Requires `chatId`: at launch crew authorises each token again with the chat's
   * rules (a file attached to that chat; a document the person named there or had open, in the chat's project scope, at
   * its current version) and stages them whole, read-only, in the run's documents folder (`records/`, with a
   * `MANIFEST.json` of sha256s); a pdf also gets a full-text `<name>.txt` derivative, labelled as extracted text. A
   * token that fails is a 400 naming it (`code: 'documents_refused'`), never a silently smaller set. A retry or reshape
   * (`retryOf`) reuses the earlier run's staged documents when it sends none. Check
   * `GET /workflows/catalog?v=2`'s `inputKinds` includes `documents` before sending: an older daemon's strict launch
   * schema rejects the key with a 400.
   */
  documents?: string[];
  /**
   * (DES-CATALOG-002 §2.d piece 4, CS4) The run's source pick: the registered sources (by name; `web` is crew's web
   * source) its units may read, at every step and re-plan. `[]` = none. ABSENT = no pick (every source the switches
   * allow, as before). Each name must be a source of the run's project whose "Agents can query" switch is on: otherwise a
   * 400 naming it (`code: 'sources_refused'`). Persisted on the run; a retry or reshape (`retryOf`) keeps the earlier
   * pick when it sends none. Check `inputKinds` includes `sources` before sending.
   */
  sources?: string[];
  /**
   * Retry lineage (DES-UX-001 §8.3, CREW-UX-3; api-types 0.8.0): the id of the run this
   * launch retries. Must name an EXISTING run id — an unknown id fails the launch (400 with
   * a named error), never a silently unrecorded lineage. The daemon persists it, echoes it
   * as `AgentSession.retry_of`, and carries it in the `run.launched` audit entry's detail,
   * so provenance renders "retry of {id}" from the system of record, not prompt equality.
   * Omit when the launch is not a retry.
   */
  retryOf?: string;
  /**
   * Ad-hoc campaign attach (wicked-studio#27; api-types 0.19.0): file this run onto an EXISTING
   * campaign's surface. Validated at launch, loudly: an unknown campaign id fails the launch
   * with a 404 naming it (nothing is launched); a deployment whose engine addon lacks the
   * campaign bindings answers 501 ("upgrade the engine", never "fix your request").
   *
   * The attach is daemon-side provenance ONLY (recorded in the `run.launched` audit entry,
   * restart-durable, echoed as `AgentSession.campaign_id`): the run executes byte-identically
   * to an unattached launch — it does NOT become a DAG node, is never scheduled, gated, or
   * cancelled by the campaign, and the campaign's own lifecycle ignores it. It appears on the
   * campaigns surface as a `Campaign.attached_runs` entry. Mutually exclusive with
   * `groupLabel` (both ⇒ 400). Omit both for pre-0.19 behavior, byte for byte.
   */
  campaignId?: string;
  /**
   * Ad-hoc label grouping, created on first use (wicked-studio#27; api-types 0.19.0): runs
   * launched with the same label form one group — no pre-registration, no scheduler, no DAG,
   * no shared gates; pure provenance for "these sibling launches are one effort". 1–200
   * chars. Served as a `RunGroup` row beside the campaigns on `GET /campaigns` and echoed as
   * `AgentSession.group_label`. Mutually exclusive with `campaignId` (both ⇒ 400).
   */
  groupLabel?: string;
  /**
   * The surface that triggered this launch (crew#632; additive). `'studio'` (web UI), `'cli'`
   * (wicked-crew CLI), or `'api'` (programmatic caller). Persisted in the `run.launched` audit
   * entry and echoed as `AgentSession.channel`. Absent ⇒ origin unknown. Check
   * `GET /health.capabilities.seatChipOnCreate` to confirm the daemon accepts the field before
   * sending — an older daemon's strict schema rejects unknown keys with a 400.
   */
  channel?: 'studio' | 'cli' | 'api';
  /**
   * An opaque caller-supplied identifier for the user or system that triggered the launch
   * (crew#632; additive). Persisted in the `run.launched` audit entry and echoed as
   * `AgentSession.launch_actor`. Absent ⇒ caller omitted it. Subject to the same daemon-version
   * guard as `channel` above.
   */
  actor?: string;
  /**
   * (crew#825; additive) Issue refs the intent names that the daemon must NOT read and append to
   * the problem (`"541"`, `"#541"`, `"owner/repo#541"`; at most 50) — a reference in passing is not
   * a request to inline the issue. Answered as `LaunchRunResponse.linkedIssues[]` entries with
   * `excluded: true`. Send only when `GET /health.capabilities.linkedIssuesExclude === true`.
   */
  excludeLinkedIssues?: string[];
  /**
   * (crew ≥ 0.9.0; wicked-core#850 EX-01/EX-02) The EXPLICIT opt-in to reduced assurance: the
   * creator's seat may evaluate its own work and a pinned gate may pass with its judge skipped for
   * want of a distinct seat — both disclosed on every receipt (`AgentSession.assurance.mode:
   * 'reduced'`). Omitted or `false` (the same): full assurance — a run that would grade on its
   * creator's seat parks at the engine's `dead_seat` gate, a gate whose judge had no distinct seat
   * holds (`judge_unavailable`), and a one-CLI launch is answered with
   * `LaunchRunResponse.assuranceNotice`. It never waives `qe_acceptance`. A client must ask its
   * operator before sending `true`; send it only when `GET /health.capabilities.reducedAssurance === true`.
   * @deprecated (api-types 0.231.0) Replaced by stand-ins ({@link LaunchRunBody.standIns}); removed after studio
   * stops sending it (DES-STANDIN-001 K3).
   */
  reducedAssurance?: boolean;
  /**
   * (api-types 0.231.0, DES-STANDIN-001 §3.8, §4) The person consents to STAND-INS for this job: when too few
   * helpers are signed in to check it independently, a fresh session of a signed-in helper (one that sees the work
   * but none of the builder's reasoning) fills the missing reviewer, judge or QE reviewer, labelled everywhere and
   * never counted as independent. Send it only after the person chose "this job" on a `409 stand_in_choice`
   * ({@link StandInChoiceRefusal.retryWith}), with the rest of the request unchanged. Human only: a worker's bearer
   * is refused 403. The daemon stamps who and when. Only when `GET /health.capabilities.standIns === true`.
   */
  standIns?: true;
  /**
   * (api-types 0.106.0; wicked-core QE-IN-APP-WORKFLOWS) SKIP a required QE acceptance, for this
   * reason (non-empty, the operator's own words). Persisted on the contract
   * (`assurance.qe.status: 'skipped'`, `basis: 'operator'`) and labelled on the run, every gate and
   * the delivery ("QE acceptance skipped by operator: <reason>"). Omitted: a required QE acceptance
   * is not skipped — unless the daemon's {@link SystemSettings.qeAcceptance} is `'off'`, which skips it
   * the same way with a reason naming the setting (a `forceQeAcceptance: true` launch still requires
   * it). 400 beside `forceQeAcceptance`; the engine refuses it on a run whose workflow
   * does not require QE acceptance. Send only when `GET /health.capabilities.qeAcceptanceOverride`.
   */
  skipQeAcceptance?: { reason: string };
  /**
   * (api-types 0.106.0) REQUIRE QE acceptance whatever the run's impact score says (no waiver).
   * `false` is the same as omitting it. 400 beside `skipQeAcceptance`.
   */
  forceQeAcceptance?: boolean;
  /** (api-types 0.192.0, DES-CATALOG-002 §4.4) What this launch is the shape of ({@link LaunchShape}). Send only where
   *  `GET /health.capabilities.launchShape` is true. */
  shape?: LaunchShape;
  /** (api-types 0.232.0, J6 K1) What a `domain-extraction` launch maps ({@link DomainScope}): REQUIRED on that
   *  workflow (400 without it), refused on any other. Start sends the scope card's `scopeHash`, so a run whose code
   *  changed since the preview refuses before any model call. */
  domainScope?: DomainScope;
}

/** `POST /linked-issues/preview` (crew#825): what a workflow launch of `problem` WOULD append. */
export interface LinkedIssuesPreviewBody {
  problem: string;
  repoRef?: string;
  excludeLinkedIssues?: string[];
  /**
   * (api-types 0.187.0, DES-PM-001 §3.2) The project the launch is filed in: with a registered PM source, a
   * reference resolves only through the tracker set of this project and `repoRef`.
   */
  projectId?: string;
}

/** The `POST /linked-issues/preview` 200 body: the same reading `POST /runs` does, nothing launched. */
export interface LinkedIssuesPreviewResponse {
  issues: LinkedIssue[];
  /** Characters the block would add to the problem; `0` when nothing would be appended. */
  appendedChars: number;
  /** Present when the reading itself failed (the repo list or gh unreadable): a launch now runs on
   *  the intent alone, exactly as `POST /runs` does on the same fault. */
  error?: string;
}

/**
 * One issue a launch's intent linked (`#N`, `owner/repo#N`, an issue URL) and whether the daemon
 * could read it (crew#627, additive). A governed worker cannot read GitHub, so for a workflow launch
 * the daemon reads each linked issue under its own identity (`gh issue view`, at most 5) and appends
 * the title, state, body and comments to the problem the engine plans from, inside a marked block.
 * `resolved: false` names why (`error`) — shown, never skipped.
 */
export interface LinkedIssue {
  ref: string;
  resolved: boolean;
  /** Present when `resolved`. */
  title?: string;
  /** Present when not `resolved`: why, in one line. */
  error?: string;
  /** (crew#825; additive) Present when `resolved`: characters this issue adds to the problem. */
  chars?: number;
  /** (crew#825; additive) `true` when the launch left this ref out (`excludeLinkedIssues`). */
  excluded?: true;
  /**
   * (api-types 0.187.0, DES-PM-001 §3.2, Q-PM5) Read through a registered PM source: the tracker that admitted it,
   * that source's registry name, and its system. Absent on the daemon's `gh` path (no GitHub source registered).
   */
  trackerId?: string;
  source?: string;
  system?: PmSystem;
  /**
   * (api-types 0.187.0) Why it was not read, as a code: `not_linked` (no tracker of the run's project or repos has
   * it), `ambiguous` (two trackers in the set share the key: pick one, which writes `<source>:<KEY-N>`), `hidden`
   * (the source's Agents switches keep this project out), `query_off`, `unavailable` (the vendor could not be
   * read), `not_found`. To pick among `ambiguous` candidates, write `<source>:<KEY-N>` (two sources) or
   * `<source>@<tenant>:<KEY-N>` (two sites behind one source).
   */
  code?: 'not_linked' | 'ambiguous' | 'hidden' | 'query_off' | 'unavailable' | 'not_found';
  /** (api-types 0.187.0) `ambiguous` only: the trackers that share the key, for the composer to pick from. */
  candidates?: Array<{ source: string; tenant: string; tenantLabel?: string; key: string; trackerId: string }>;
}

/** The `POST /runs` 201 body. `linkedIssues` (crew#627, additive) is present when the intent of a
 *  workflow launch named at least one issue; absent otherwise and on an older daemon. */
export interface LaunchRunResponse {
  runId: string;
  linkedIssues?: LinkedIssue[];
  /**
   * (crew#755; api-types 0.76.0) PRESENT when the launch named neither a `workflow` nor a `plan`:
   * the run uses the engine's free-text planner (one step, the brief verbatim; no phases, checks or
   * delivery), and `notice` says so in words a composer can show. ABSENT on every other launch.
   */
  freeText?: { notice: string };
  /**
   * (crew#874) PRESENT when the installed wicked-garden is not the one the published skills
   * generation was built from: the run executes the PUBLISHED generation, and this says so — the
   * same `skills.installed-ahead` finding `GET /diagnostics.skills.findings` carries.
   */
  skillsWarning?: { kind: 'skills.installed-ahead'; severity: 'warning'; message: string };
  /** (crew ≥ 0.9.0; wicked-core#850) PRESENT when a full-assurance launch's usable seats are all one
   *  CLI: the run will wait at a gate for a distinct seat. ABSENT otherwise. */
  assuranceNotice?: LaunchAssuranceNotice;
  /** (api-types 0.149.0) PRESENT (`true`) when the run launched in power mode; absent means phased. */
  power?: boolean | undefined;
  /** (api-types 0.149.0) Power mode was wanted (the launch or the setting) but the run is phased: why, in one line. */
  powerNotice?: string | undefined;
  /** (api-types 0.211.0; studio#1150) PRESENT when the launch ran in power mode and its body named a `humanConfirm` other
   *  than `none`: a power run asks once, at hand-off, so that posture is not kept — this says so, in one line, instead of
   *  dropping it silently. Send `power: false` to keep a step gate. */
  humanConfirmNotice?: string | undefined;
}

/**
 * (api-types 0.212.0; studio#1150) Body for `POST /runs/preview`: the launch body's fields that decide its human gates,
 * spelled as on {@link LaunchRunBody}. Nothing is launched.
 */
export interface LaunchPreviewBody {
  power?: boolean;
  repoRef?: string;
  workflow?: string;
  plan?: LaunchPlan;
  projectId?: string;
  humanConfirm?: string;
  deliver?: 'pr' | 'none';
  deliverGate?: 'human' | 'auto';
  /** (api-types 0.232.0, J6 K1) On a `domain-extraction` body with a `repoRef`: the scope to preview; the answer
   *  then carries its {@link DomainScopeCard}. */
  domainScope?: DomainScope;
}

/** (api-types 0.232.0, J6 K1) What a domain model run covers: the person's words, and the phrases they kept. */
export interface DomainScope {
  /** "What should the model cover?" (1–2000 chars). */
  intent: string;
  /** Phrases of the intent the person kept or typed (each 1–200 chars, at most 50). */
  phrases?: string[];
  /** The {@link DomainScopeCard.scopeHash} the person saw (launch only). */
  scopeHash?: string;
  /** A short name for the model's sentences (e.g. "payroll"). */
  description?: string;
}

/**
 * (api-types 0.232.0, J6 K1) The scope card of a `domain-extraction` preview: what the intent matched in the code,
 * computed by garden's `scripts/domain/scope.py` over the repository's checkout and estate store (no model call).
 */
export interface DomainScopeCard {
  /** The hash Start sends back as {@link DomainScope.scopeHash}. */
  scopeHash: string;
  /** Phrase → the code names it matched. */
  phrases: Record<string, string[]>;
  /** Phrases that matched no code: name a file, function or program instead, or drop them. */
  unmatchedPhrases: string[];
  /** Files whose code is in scope, repository-relative. */
  files: string[];
  /** How many targets (units and line ranges) the run states rules for. */
  targets: number;
  /** "Reached from": the first callers by hop count, and how many more. */
  reachedFrom: string[];
  reachedMore: number;
  /** Questions the scope could not settle by itself (e.g. which of two programs). */
  questions: string[];
}

/**
 * (api-types 0.212.0; studio#1150) The human gates a launch of that body keeps — crew's ONE decision, the same one
 * `POST /runs` hands the engine. A launch form shows this, and sends `power` as shown so the daemon setting cannot change
 * it in between.
 */
export interface LaunchPreviewPosture {
  /** The run runs in power mode: no plan-approval or step gate, it asks at hand-off (when it delivers with a person). */
  power: boolean;
  /** The step posture the engine keeps (`none` under power); absent: none sent, the engine's default. */
  humanConfirm?: string | undefined;
  /** Whether the run delivers a PR. */
  deliver: 'pr' | 'none';
  /** Delivery follows verify with no person (`deliverGate: 'auto'`). */
  autoDeliver: boolean;
  /** Power was wanted and the run runs phased: why. */
  powerNotice?: string | undefined;
  /** A power run drops the posture the body named: said so. */
  humanConfirmNotice?: string | undefined;
}

/** (api-types 0.212.0) `POST /runs/preview`'s answer. */
export interface LaunchPreviewResponse {
  posture: LaunchPreviewPosture;
  /** (api-types 0.232.0, J6 K1) On a `domain-extraction` body with a repository and a scope: its card. Absent
   *  otherwise. */
  scopeCard?: DomainScopeCard;
  /** (api-types 0.232.0) Why no card could be computed (no checkout, no code graph, the scope failed), when one was
   *  asked for. */
  scopeError?: string;
}

/**
 * Body for `PUT /runs/:id/guidance` (DES-UX-002 §7.2, CREW-UX-7; api-types 0.9.0) — upsert the
 * run's ONE durable operator guidance note. `text: ''` CLEARS the note (the DTO field returns
 * to absent). Capped at 8192 UTF-8 bytes — beyond it the daemon answers 400 with a named
 * error. An unknown run is a 404. The write is audit-trailed (`action: 'guidance.set'` with
 * the authenticated actor) and survives daemon restart.
 */
export interface SetGuidanceBody {
  text: string;
}

/** Response of `PUT /runs/:id/guidance` — echoes what was stored (`''` after a clear). */
export interface SetGuidanceResult {
  runId: string;
  guidance: string;
}

/**
 * Response of `POST /runs/:id/deliver` (crew#393; api-types 0.18.0) — post-hoc delivery: lift a
 * COMPLETED repo-scoped run's stranded worktree into a PR with the SAME hardened script the
 * deliver phase runs (crew#293/#317: commit the run's work, refuse the default branch, rebase
 * onto origin's default branch — a conflict fails LOUDLY with nothing pushed — push, `gh pr
 * create`, and re-derive success from a real PR URL). Takes no body.
 *
 * Idempotent: a run that already delivered answers 200 with the SAME recorded `prUrl` — a second
 * call never opens a second PR. Failure is loud, never silent: 404 (unknown run), 409 (run not
 * completed / repo-less / worktree gone / a delivery already in flight / the script itself failed
 * — the body's `error` carries the script's own words, e.g. the rebase-conflict message), 500
 * (the script produced no verifiable PR URL, or could not be spawned).
 */
/**
 * (crew#720) The deliver phase's provider credential preflight — ONE shape for GitHub and Azure
 * DevOps. Presence only: no value is ever read into a crew record.
 *  - GitHub: `GH_TOKEN` exported (`source: 'gh_token'`), else a gh login for github.com
 *    (`'gh_login'`); gh absent or signed out is `missing` (`missing: ['gh auth login', 'GH_TOKEN']`).
 *  - Azure DevOps: the service principal `CREW_ADO_TENANT_ID` + `CREW_ADO_CLIENT_ID` +
 *    `CREW_ADO_CLIENT_SECRET` (`'service_principal'`), else `AZURE_DEVOPS_EXT_PAT` (`'pat'`).
 *  - GitLab (crew#2011 C2, api-types next): glab's own sign-in for the origin's host (`'glab_login'`); glab absent or
 *    signed out is `missing` (`missing: ['glab auth login --hostname <host>']`).
 * `unknown` = the probe could not answer (gh or glab timed out) — never read it as missing.
 */
export interface DeliverCredentials {
  provider: 'github' | 'azure_devops' | 'gitlab';
  status: 'configured' | 'missing' | 'unknown';
  source: 'gh_token' | 'gh_login' | 'glab_login' | 'service_principal' | 'pat' | null;
  /** What to set when `missing` (env var names, commands), in the order the phase tries them. */
  missing: string[];
  /** One sentence, for the gate card and the run record. */
  message: string;
}

/** (crew#720) A run's final-codebase zip (`AgentSession.codebase_archive`). */
export interface CodebaseArchive {
  /** Daemon-relative: `/api/v1/runs/<id>/artifacts/codebase.zip` (also answers `X-Content-SHA256`). */
  url: string;
  /** Hex sha256 of the zip's bytes. */
  sha256: string;
  bytes: number;
  /** The git tree the zip was written from (`git archive --format=zip <tree>`): HEAD plus the
   *  worktree's tracked changes plus the untracked files the deliver phase ships — never `.git`,
   *  gitignored files, or untracked `.env*` / key material. */
  tree: string;
  /** The commit the tree was taken on; `null` on an unborn branch. */
  commit: string | null;
  /** Unix millis. */
  created_at: number;
  /** `deliver`: the deliver phase's output landed (or a post-hoc deliver ran); `run_end`: the run ended. */
  trigger: 'deliver' | 'run_end';
  /** `worktree`: read from the live run worktree; `branch`: from the retained `wicked/<run>` branch. */
  source: 'worktree' | 'branch';
}

/** Live GitHub PR status for a recorded delivery. */
export interface RunPullRequest {
  number: number;
  url: string;
  state: string;
  mergeable: string;
  mergeStateStatus: string;
  baseRefName: string;
  headRefName: string;
  headSha: string;
  deliveredHead?: string;
  headMoved: boolean;
  failingChecks: string[];
}

/** A leased base-only rebase whose exact new tree passed repository checks. */
export interface RedeliverRunResult {
  prUrl: string;
  oldHead: string;
  newHead: string;
  checks: { passed: true; count: number; names: string[] };
  conflictsResolved: string[];
}

export interface DeliverRunResult {
  prUrl: string;
  /** (crew#720) The final-codebase zip taken for this delivery (also on `AgentSession.codebase_archive`).
   *  ABSENT when no archive could be taken, and on an idempotent replay. */
  codebase?: CodebaseArchive;
  /** (crew ≥ 0.9.0, EX-04) Always `verified: false, via: 'post_hoc'` here: nothing re-verified the
   *  delivered tree. ABSENT on an idempotent replay of a delivery recorded before crew 0.9.0. */
  assurance?: DeliveryAssurance;
}

/**
 * The 409 body of `POST /runs/:id/resume` on a TERMINAL run (crew#311; api-types 0.18.0).
 *
 * The engine's `resume_run` no-ops on a completed/cancelled run and answers the status token, so
 * the route used to reply `200 {"status":"cancelled"}` — on the exact runs an operator was trying
 * to rescue, the recovery affordance read as "resume destroyed my run". A terminal run is now
 * refused with 409 and the ACTUAL recovery named machine-readably:
 *
 *   - `'retry'`   — relaunch as a new run with `POST /runs {"retryOf":"<id>"}` (cancelled runs,
 *     and completed runs with nothing liftable — including a `delivery: 'vacuous'` run, whose
 *     units produced no work at all);
 *   - `'deliver'` — the run completed with unlifted work in its worktree (`delivery:
 *     'stranded'`): lift it with `POST /runs/:id/deliver`.
 *
 * A FAILED run is not terminal for resume: it re-enters at the cursor as before (200 + status).
 */
export interface ResumeRefusal {
  /** Human-readable refusal naming the run's terminal status and the recovery, verbatim. */
  error: string;
  recovery: 'retry' | 'deliver';
}

// ── Governance types (crew#40/41) ──────────────────────────────────────────────

/** Per-app breakdown within a `CoverageReport`. */
export interface CoveragePerApp {
  app: string;
  behavior_bearing: number;
  resolved: number;
  risk_flagged: number;
  unaccounted: number;
  coverage: number;
}

/** A behavior-bearing node without a coverage annotation (a coverage hole). */
export interface UnaccountedNode {
  symbol_id: string;
  name?: string;
  kind?: string;
  file?: string;
  app?: string;
}

/**
 * Front-half coverage gate report (`wicked-governance::CoverageReport`).
 * `null` when the graph store has no nodes.
 */
export interface CoverageReport {
  total: number;
  behavior_bearing: number;
  resolved: number;
  risk_flagged: number;
  unaccounted: number;
  coverage: number;
  resolved_rate: number;
  mean_confidence: number;
  resolve_threshold: number;
  per_app: CoveragePerApp[];
  unaccounted_nodes: UnaccountedNode[];
}

/** One entry of a repo's code-graph summary — a node kind and how many the graph holds (#122). The summary route
 *  (`GET /governance/graph?repo=`) answers `{ kinds: GraphKind[] }`; for a registered repo with no code graph yet it is
 *  `{ kinds: [], code: 'not_indexed', error }` with status 200 (studio#1402, a 404 before); an unknown repo is a 404. */
export interface GraphKind {
  kind: string;
  count: number;
}

// ── Workflow viewer + domain-model browser types (crew#44) ──────────────────

/** Gate position in the value→strategy→execution ladder. */
export type GateType = 'value' | 'strategy' | 'execution';

/**
 * Human-confirm spec for a phase gate (serde flattened from Rust enum).
 *
 * `'consent_before'` (wicked-core#805 / core#801, core-ts >= 0.7.43; crew#888): the engine pauses
 * BEFORE the phase runs, with `awaitingHuman{gateKind: 'consent'}`, whatever the run-level
 * `humanConfirm` policy, and nothing pauses after it. Approve runs the phase; reject cancels the run
 * with nothing in the phase run. A standing order never answers a `consent` gate.
 */
export type GateSpec =
  | 'auto'
  | 'consent_before'
  | { human_confirm: { unconditional: boolean } }
  | { human_confirm_if: 'verdict_not_pass' };

/** Evaluator≠creator role for a phase. */
export type PhaseRole = 'neutral' | 'creator' | 'evaluator';

/** Methodology stage for a phase (same tokens as {@link StageKind}). */
export type StageKindPhase = 'recon' | 'build' | 'review' | 'test';

/** How a phase executes — agent (council-routed CLI) or tool (direct command). */
export type PhaseExecutor =
  | { type: 'agent' }
  | { type: 'tool'; cmd: string[] };

/** One ordered phase of a workflow — pure data. */
export interface PhaseDef {
  id: string;
  kind: StageKindPhase;
  /** (api-types 0.192.0) The step's gate rubric ({@link PresetStep.rubric}), as the composed phase carries it. */
  rubric?: string;
  /**
   * (crew#894, wicked-core#810) The phase's worker pool, `1..=4` (absent = 1): one creator plus
   * `pool - 1` monitors, inside a TEAM run only. A user workflow declaring `pool > 1` is refused at
   * registration (`pool outside a team run`), and so is a value outside `1..=4` (`pool out of range`).
   */
  pool?: number;
  /** How the phase executes. Omitted = Agent (engine default). Tool phases bypass the council and
   *  run `cmd` directly. */
  executor?: PhaseExecutor;
  /** Per-phase agent instructions folded into the unit prompt by the engine (core PhaseDef.instructions,
   * Option<String>). Absent = no extra instruction. Mirrors of core drop-ins that carry it MUST
   * reproduce it verbatim or the runtime def diverges from core's — FINDING-011. */
  instructions?: string | null;
  gate_type: GateType | null;
  gate: GateSpec;
  executes_code: boolean;
  /**
   * The phase must REPORT what it captured (wicked-core#535 / BC-80; additive, engine ≥ the
   * release carrying it — an older engine's strict def parser refuses the key). Its output must
   * carry `wicked-capture-report {"derived": N, "submitted": M, "failed": K}`; a missing marker, a
   * failed submission and proposals derived but never submitted each deny the unit into the human
   * gate. An honest `0/0/0` passes. Absent/false ⇒ not parsed (every phase but `capture`).
   */
  requires_capture_report?: boolean;
  verified_evidence: boolean;
  required_deliverables: string[];
  depends_on: string[];
  role: PhaseRole;
  skill_ref: string | null;
  allowed_skills: string[];
  validator_pin: string | null;
}

/** A workflow — id + ordered phases. */
export interface WorkflowDef {
  id: string;
  phases: PhaseDef[];
  /** True for built-in workflows that have dedicated entry points and must not appear in the work-mode selector. */
  is_system?: boolean;
  /**
   * The BASE skill every agent phase of THIS workflow follows (wicked-core#468; additive, engine
   * ≥ the release carrying it — an older engine's strict def parser refuses the key). The engine
   * leads every unit prompt with `Invoke your skill "<base>" … and follow its §<role> section`
   * before the phase's `skill_ref` directive. Absent ⇒ the daemon's `SystemSettings.baseSkillRef`
   * default (exported as `WICKED_BASE_SKILL_REF`); `""` ⇒ an explicit opt-out for this workflow.
   * Gated at intake: a launch whose snapshot lacks the skill is refused before any unit is planned.
   */
  base_skill_ref?: string | null;
  /**
   * (api-types 0.102.0; wicked-core#850, core-ts ≥ 0.7.46) The instruments a run of this workflow
   * REQUIRES: `distinct_evaluator`, `judge`, `qe_acceptance`. ABSENT ⇒ the first two. An unknown or
   * repeated token refuses the def at load. `qe_acceptance` is enforced by crew at delivery (an
   * attributed QE PASS, or no push) and is never waived by `reducedAssurance`.
   */
  required_instruments?: string[] | null;
  /**
   * (api-types 0.123.0; DES-CHAT-FIRST-001 C2, wicked-core-ts after 0.12.1) How the workflow is
   * described to an operator: a short display name (`"Build a feature"`). Display data only — the
   * daemon never sends it to the engine (whose def parser is strict). Served on a built-in that is
   * not a system workflow, copied from its preset ({@link Preset.title}); ABSENT on a system workflow,
   * a runtime def, and on any daemon or engine older than the field. Absent ⇒ show the `id`.
   */
  title?: string;
  /** (api-types 0.123.0, C2) One line on what the workflow does. Absent as {@link WorkflowDef.title} is. */
  summary?: string;
  /** (api-types 0.123.0, C2) 2–4 short phrases saying when to pick it. Absent as {@link WorkflowDef.title} is. */
  use_when?: string[];
}

/** A drop-in workflow definition the ENGINE refused, with the engine's own reason (wicked-crew#718). */
export interface RefusedWorkflow {
  /** The def's id, as its file named it. */
  id: string;
  /**
   * wicked-core's refusal, verbatim — e.g. `gate evaluates nothing: write-a-note — the phase
   * declares executes_code but pins no validator and has no human gate, so its gate would approve
   * with nothing checked.`
   */
  reason: string;
}

/**
 * `GET /workflows` (wicked-crew#718). `workflows` is what the ENGINE accepted — the only defs a
 * launch can name. `unavailable` is the drop-ins it refused, with its reason, so a def that cannot
 * be launched is NAMED rather than offered and then 400'd `unknown workflow`. Absent on a daemon
 * older than the release carrying it (read it as `[]`).
 */
export interface WorkflowsResponse {
  workflows: WorkflowDef[];
  unavailable?: RefusedWorkflow[];
}

/** Top-level requirements_graph.json artifact (schema 1.0.0). */
export interface DomainGraph {
  metadata: { schema_version: string; migration_mode: string; source?: string };
  domains: Record<string, DomainGraphDomain>;
}

/** A capability domain in the requirements graph. */
export interface DomainGraphDomain {
  description?: string;
  cluster_id?: number;
  requirements: Record<string, DomainGraphRequirement>;
  entities: Record<string, { description?: string }>;
}

/** A requirement in a domain. */
export interface DomainGraphRequirement {
  title: string;
  description: string;
  status?: string;
  disposition?: string;
  business_rules: Array<{ id: string; statement: string; confidence: number; provenance: { source: string } }>;
  validations: Array<{ id: string; statement: string; confidence?: number }>;
  error_paths: Array<{ id: string; statement: string }>;
}

/** Coverage stats from `wicked-core coverage --json` — present when code is indexed but domain not yet annotated. */
export interface DomainCoverage {
  coverage: number;
  total: number;
  behavior_bearing: number;
  resolved: number;
}

/**
 * `POST /seats/:cli/logout` (crew#615): the PTY size for the terminal the daemon opens running the
 * seat's own `logout_invocation`, also used by `POST /seats/:cli/container-login` for the disposable
 * login container. Both optional (default 100 x 30). `POST /seats/:cli/login` is
 * GONE from api-types 0.115.0 (DES-seats-page Q3): sign-in is a command the operator runs in their
 * own terminal (`RosterSeat.login_invocation`).
 */
export interface SeatSessionBody {
  cols?: number;
  rows?: number;
}

/**
 * The answer to {@link SeatSessionBody}: the terminal running the seat's sign-in / sign-out
 * command. Drive and read it over `/ws/terminals/:id` (a device URL streams there). 404 when the
 * seat is unknown or its CLI documents no such command.
 */
export interface SeatSessionResponse {
  terminalId: string;
  /** The seat key the command was run for. */
  cli: string;
  /** `login` is no longer produced (api-types 0.115.0: the login route is gone). */
  action: 'login' | 'logout';
}

/** (api-types 0.207.0, k8s runner, wicked-crew#1504) The k8s runner's refusals join: `no_cluster`, `cluster_unreachable`, `controller_missing`,
 *  `pids_unlimited`, `policy_refused`, `admission_pending`, `image_unavailable`, `exec_stream_lost`
 *  (wicked-core `FloorUnarmed`). `container_runtime_down` stays until the Docker path is removed. */
export type SeatSignInFailureCode =
  | 'container_runtime_down'
  | 'no_cluster'
  | 'cluster_unreachable'
  | 'controller_missing'
  | 'pids_unlimited'
  | 'policy_refused'
  | 'admission_pending'
  | 'image_unavailable'
  | 'exec_stream_lost'
  | 'cli_not_installed'
  | 'signin_already_open'
  | 'signin_superseded'
  | 'signin_failed';

/** The body of a refused sign-in. */
export interface SeatSignInFailure {
  code: SeatSignInFailureCode;
  error: string;
  cli?: string;
  terminalId?: string;
}

export interface SeatContainerLoginResponse {
  terminalId: string;
  cli: string;
  action: 'sign_in';
}

export interface SeatContainerLoginOutcome {
  cli: string;
  ok: boolean;
  files?: string[];
  expires_at?: number | null;
  error?: string;
  /** ISO-8601 time of ingestion. */
  at: string;
}

export interface SeatContainerLogoutResponse {
  cli: string;
  action: 'sign_out';
}

/** The open-terminal request body (`POST /terminals`, DES-TERMINAL-001 §6). */
export interface OpenTerminalBody {
  /** Working directory the PTY opens in. */
  cwd: string;
  /** Command to run; omit for the user's login shell. */
  cmd?: string[];
  cols: number;
  rows: number;
  /**
   * Omit for the safe governed default; `false` is the loud, opt-in UNGOVERNED
   * operator shell (surfaced as ungoverned in the UI, DES-TERMINAL-001 §7).
   */
  governed?: boolean;
}

/** Symbol-level code graph from estate (GET /repos/:id/graph). */
export interface CodeGraphNode {
  id: string;      // estate symbol ID (primary key)
  name: string;    // short display name (function/class/type name)
  kind: string;    // function | class | struct | interface | type_alias | method | enum
  file: string;    // source file path
  inDeg: number;   // incoming call/import count (hotspot indicator)
  outDeg: number;  // outgoing call/import count
  lang: string;    // language (typescript, rust, python, etc.)
}
export interface CodeGraphEdge { src: string; tgt: string; }
export interface CodeGraphData {
  nodes: CodeGraphNode[];
  edges: CodeGraphEdge[];
  /** Counts of the SERVED SLICE (`graph-view --limit`, `SystemSettings.graphNodeLimit`) — what is in `nodes`/`edges`. */
  stats: { nodeCount: number; edgeCount: number; fileCount: number };
  /**
   * Whole-graph counts (api-types 0.38.0, additive; crew#505 / F-RC1-100): what the repository's
   * estate database holds in total, from `wicked-estate stats`, so a tile can read "150 of 5,470
   * symbols shown" instead of presenting the slice as the repo. ABSENT when the stats line did not
   * parse or on a daemon before the field — then only the slice is known; never substitute `stats`.
   */
  totals?: { nodes: number; edges: number; files: number };
}

/**
 * `GET /api/v1/repos/:id/deliver-target` (R3) — where a delivering launch on this repo would push,
 * read by the same origin preflight the deliver gate card uses (crew#730). `sentence` is the gate's
 * own target sentence for a run not yet started ("the run branch"); show it verbatim.
 *  - `github`  — a github.com origin; `githubRepo` is its `owner/repo` on github.com or
 *                ssh.github.com, and `null` on another `*.github.com` host (gist, api);
 *  - `local`   — a filesystem path or `file://` URL: no pull request can be opened against it;
 *  - `other`   — another host: a pull request opens only if gh resolves it as a GitHub host;
 *  - `none`    — the checkout has no `origin` remote: the push will fail;
 *  - `unknown` — the origin could not be read; the sentence claims nothing either way.
 */
export interface DeliverTargetResponse {
  repo: string;
  origin: 'github' | 'local' | 'other' | 'none' | 'unknown';
  githubRepo: string | null;
  sentence: string;
  /** (crew#720) Where the pull request opens when the origin is Azure DevOps: `org/project/repo`;
   *  `null` otherwise. ABSENT on an older daemon. */
  adoRepo?: string | null;
  /** (crew#720) The provider credential preflight for this origin — `missing` says what to set
   *  BEFORE launching. `null` when no provider applies (a local or other origin); ABSENT on an older daemon. */
  credentials?: DeliverCredentials | null;
}

/**
 * `GET /repos/:id/graph` → 200 (api-types 0.35.0, F-2R2-005). `graph: null` = the repo's code
 * graph has not been built (nothing at its registered graph path) — and `reason` says WHY, so a
 * consumer of this route alone can tell "not indexed" from "empty": the same finding text the
 * repos wire carries when the engine has one (`finding` — e.g. `in_tree_code_graph_ignored`: a
 * checkout's in-tree graph is ignored and no live graph exists yet; re-run onboarding), else the
 * daemon's own sentence. Both absent when `graph` is present.
 */
export interface RepoGraphResponse {
  graph: CodeGraphData | null;
  reason?: string;
  finding?: RepoFinding;
}

/** One row of `GET /repos/:id/git-history` (`?limit=` 1..500, default 20; newest first). */
export interface GitCommit {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string;
}

export interface GitContributor {
  commits: number;
  name: string;
  email: string;
}

/**
 * `GET /api/v1/settings/start-on-login` (studio#1324): whether this daemon's port starts at login. The unit is the
 * one `wicked-crew serve --install-service` writes for the port (crew#1469): a launchd agent on macOS, a systemd user
 * unit on Linux. Elsewhere (`platform: 'other'`, Windows) nothing is automated: the install command prints a Task
 * Scheduler recipe and `installed` is always false. Installing and removing stay CLI steps; these are their commands.
 */
export interface StartOnLoginStatus {
  platform: 'darwin' | 'linux' | 'other';
  /** The port this daemon listens on: the unit is per port. */
  port: number;
  installed: boolean;
  /** The unit file, home-relative (`~/Library/LaunchAgents/…`); `null` when none is installed. */
  unit: string | null;
  /** `wicked-crew serve --port <port> --install-service`: always the port, so a shell's `CREW_PORT` can't redirect it. */
  installCommand: string;
  /** `wicked-crew serve --port <port> --uninstall-service`. */
  uninstallCommand: string;
}

/** Daemon-persisted system settings (~/.config/wicked-core/settings.json). */
/** (crew#2011, api-types next) One operator-declared forge host (`SystemSettings.forgeHosts`): a lowercase host
 *  name as the origin URL's host reads (no scheme, port, path or userinfo), and the provider it is. */
export interface ForgeHost {
  host: string;
  /** The providers crew can deliver to on a host of the operator's own: a GitHub Enterprise Server, or (crew#2011 C2,
   *  api-types next) a self-managed GitLab. */
  kind: 'github' | 'gitlab';
}

export interface SystemSettings {
  /** Max nodes returned by wicked-estate graph-view (default 150). */
  graphNodeLimit: number;
  /**
   * (api-types 0.149.0) "Power mode for new jobs": the default of `LaunchRunBody.power` when a launch omits it.
   * ABSENT = `true` (the shipped default is on). Human actors only.
   */
  powerModeDefault?: boolean | undefined;
  /**
   * (api-types 0.231.0, DES-STANDIN-001 §4) Settings → Checks → "Stand-in review": `ask` (the default; a job that
   * can't be checked independently asks first, `409 stand_in_choice`) or `always` (use stand-ins whenever a helper
   * is missing; every stand-in is labelled). ABSENT = `ask`. Human actors only. Read by every launch through
   * crew's launcher (studio's Start, the API, a chat proposal's Start, capture, a product plan) and (api-types 0.234.0,
   * crew#1884) by a scheduled launch, which records the setting's saved author as its consent. A review
   * (review-change, review-recent-work), the evals, a demo and a reduced launch take no stand-ins either way.
   */
  standInReview?: 'ask' | 'always' | undefined;
  /**
   * (api-types 0.232.0, wicked-core#1930 F6) Who turned `standInReview` to `always`, and when: the consent a launch under
   * the setting records (`RunAssurance.standIn`, `via: 'setting'`), so a workload token's launch names the person and
   * not itself. The daemon writes it from the person's own request (`PUT /settings`, or a `use_stand_ins` answer with
   * `scope: 'always'`); a body that sends it has it dropped (named in the audit entry's `ignored`). A `PUT` of `always`
   * when it is already `always` keeps the author; a `use_stand_ins` every-job answer records its person afresh; saving
   * `ask` clears it. ABSENT when no author is recorded (a setting saved before this field, or turned on by hand): a
   * launch then records
   * `by: 'the standInReview setting (author not recorded)'`.
   */
  standInConsent?: StandInConsent | undefined;
  /**
   * (api-types 0.214.0; F1/F2, B7) "Use <seat> for new work": the seats new chats and jobs are drawn from (roster keys). ABSENT or `null`
   * = the default rule (every seat that can work, opt-in seats left out). A seat named on a job is still used.
   * Human actors only.
   */
  newWorkSeats?: string[] | null | undefined;
  /**
   * The watch registry's operator settings (TR-W5a, api-types 0.73.0): only `enabled` and
   * `threshold` of a shipped entry, and the LLM lane switch. A `watch` patch needs a human actor
   * (a worker's bearer is refused 403); the daemon stamps who changed what and when.
   */
  watch?: WatchSettings;
  /**
   * Base directory for the ENGINE-OWNED worker CLI config homes (the claude worker home is
   * `<root>/claude`). The daemon applies it as env `WICKED_WORKER_HOME` at boot and on every
   * settings change; the engine reads that env per worker spawn (acp_runner.rs), so a change
   * takes effect on the next spawn with no restart. Absolute path when set; `""` or absent =
   * the engine default `~/.wicked-worker`.
   */
  worker_config_root?: string;
  /**
   * (api-types 0.109.0, operator ruling 2026-10-11) How many seats a council convenes — councils
   * sit only on concrete decisions (a team dispute). Integer 1..9, default 3; the seats are drawn
   * AT RANDOM from the run's eligible seats (not benched, not a party to the dispute), distinct
   * model families first, and the draw's seats + seed ride the gate's receipt
   * (`AssuranceReceipt.councils`). The daemon exports it as `WICKED_COUNCIL_SIZE` at boot and on
   * every change; the engine reads it per council. Absent = the default.
   */
  councilSize?: number;
  /**
   * (api-types 0.109.0) Milliseconds between two council seat spawns of one ballot, so a council
   * never forks every heavy CLI at once. Integer 0..30000, default 3000 (`0` = all at once).
   * Exported as `WICKED_COUNCIL_SPAWN_STAGGER_MS`, read per council. Absent = the default.
   */
  councilSpawnStaggerMs?: number;
  // (api-types 0.233.0, J6 M1) `requirementsGraph` (the minimum and the page knobs, 0.159.0 / 0.163.0) is no longer a setting: a PUT
  // naming it keeps nothing (a domain model has no share to reach and no pages).
  /*
   * There is NO skills setting (skills keystone, api-types 0.28.0). The daemon-owned skills root is
   * `<state home>/skills` — the directory holding `manifest.json`, `baseline/<hash>/`, `effective/`,
   * `snapshots/<gen>/` and the `current` symlink — full stop: not configurable (a `skills_root` a
   * client sends is dropped and named in the audit entry's `ignored`; design v3.1 §1 one storage
   * root, v3.2 §1 never a user CLI directory), and there is no mirror knob either (the daemon never
   * writes into the user's own CLI directories). `GET /skills` → `root` and `GET /diagnostics` →
   * `skills.root` report where it is.
   */
  /**
   * The repo-scoped launch delivery DEFAULT (crew#393; api-types 0.18.0, additive). What a
   * `POST /runs` with `repoRef` + a CODE-WORK `workflow` (a def with at least one
   * `executes_code` phase) and NO explicit `deliver` resolves to: `'pr'` (the shipped default —
   * completed code runs open their PR) or `'none'` (work stays in the worktree, surfaced as
   * `delivery: 'stranded'`). Absent reads as `'pr'`. Never consulted when the launch body sets
   * `deliver` explicitly, and never applied to repo-less, free-text, or read-only-workflow
   * launches (those are always `'none'`).
   */
  deliverDefault?: 'pr' | 'none';
  /**
   * (api-types 0.120.0) QE ACCEPTANCE for this daemon. `'required'` (the shipped default; absent
   * reads the same): a run whose workflow requires `qe_acceptance` delivers only on an attributed
   * PASS unless its own launch sends `skipQeAcceptance`. `'off'`: every launch of such a workflow that
   * neither skips nor forces QE acceptance itself is SKIPPED, through the same skip, with a reason
   * naming this setting — `assurance.qe.status: 'skipped'`, `basis: 'operator'`, labelled on the run,
   * every gate and the delivery, and the deliver gate reads a skip, never a refusal. A launch's
   * `forceQeAcceptance: true` still requires it. `GET /health.capabilities.qeAcceptance` reports it.
   * (api-types 0.122.0) The launches the engine takes on its own — campaign nodes (as each dispatches) and
   * `wicked.crew.run.requested` bus requests — follow it too, when the engine addon carries
   * `setQeAcceptanceOff` (crew hands the setting to the engine with every settings read): such a
   * launch that gives no QE word of its own (`CampaignRunSpec.skip_qe_acceptance_reason` /
   * `force_qe_acceptance`, or the same keys on the bus request's `args`) is skipped with the same
   * reason, only when its contract requires QE acceptance. On an older addon those launches still
   * require it.
   */
  qeAcceptance?: 'required' | 'off';
  /**
   * (crew#552) Whether a completed onboarding run chains a `capture-learnings` run for the same
   * repo (filed in the onboarding run's project; proposals stay human-gated). Absent reads as
   * `true`; `false` switches the chain off. A one-off opt-out is `autoCapture: false` on
   * `POST /repos` / `POST /repos/:id/onboard`.
   */
  onboardingAutoCapture?: boolean;
  /**
   * The BASE skill every governed agent unit follows (crew#554 / wicked-core#468; additive): the
   * frontmatter name the daemon exports as the engine-config default `WICKED_BASE_SKILL_REF`, so
   * the engine leads EVERY unit prompt with `Invoke your skill "<base>" … and follow its §<role>
   * section` (`creator` | `evaluator` | `neutral`) ahead of the phase's own `skill_ref` directive.
   * A workflow def's own `base_skill_ref` overrides it (`""` there = opt-out for that workflow).
   * Shipped default `"wicked-garden-governed-worker"`; `""` = OFF (the variable is deleted).
   * Absent reads as the shipped default.
   */
  baseSkillRef?: string;
  /**
   * What a published snapshot WITHOUT the base skill means (crew#554; additive). `'warn'` (the
   * default): the daemon exports the variable ONLY when the current generation holds the skill —
   * otherwise runs proceed without the discipline directive and `GET /diagnostics.skills` carries a
   * `skills.base-skill` WARNING (a fresh install lacks the skill until the garden that ships it is
   * published). `'require'`: the variable is always exported and the engine REFUSES every launch at
   * intake until a generation holding the skill is published (`POST /runs` → 422
   * `base_skill_refused`); the finding is an `error`.
   */
  baseSkillPolicy?: 'warn' | 'require';
  /**
   * The DELIVER IDENTITY (crew#549; additive): the GitHub login the deliver phase must push as.
   * (crew#940) On a github.com origin the deliver script reads THIS login's own token from gh's
   * keyring and uses it for its gh calls and its git fetch/push alone, whatever account gh has
   * active; a login gh holds no token for is "GitHub credentials not configured", refused before
   * anything is staged. An exported `GH_TOKEN` wins, and is refused when it authenticates as
   * another login. `''`/absent ⇒ the `GH_ACCOUNT` env var decides, and unset there means the phase
   * pushes as whatever login gh holds (git's credential cross-checked), said aloud on the gate card.
   *
   * A LOGIN ONLY — never a token. The credential itself stays in gh's keyring or in the daemon's
   * `GH_TOKEN`; `GET /settings` returns this login and no secret ever.
   */
  deliverIdentityLogin?: string;
  /** (crew#1471) Opt in to requiring both commit emails to be the push login's GitHub noreply
   *  address before staging a delivery. Off by default; applies to GitHub deliveries only. */
  deliverAuthorNoreply?: boolean;
  /**
   * (crew#737) A PUSH IDENTITY PER REGISTERED REPOSITORY: repo id → the GitHub login its deliveries
   * push as, winning over {@link deliverIdentityLogin}. The deliver phase reads that account's OWN
   * gh token for the phase (`gh auth token --user`), so another tool switching gh's machine-wide
   * active account mid-run does not change who pushes; an account gh is not signed in as is named
   * on the deliver gate card before approval and refused by the phase. A repo absent (or `''`)
   * falls back to the daemon-wide identity, else the CLI's active account. Logins only — never a
   * token. `PUT /settings` replaces the whole map; `{}` clears it.
   */
  deliverIdentityByRepo?: Record<string, string>;
  /**
   * (crew#2011, api-types next) FORGE HOSTS THE OPERATOR DECLARES: a self-hosted forge is never guessed from a
   * URL's shape. A repository whose origin is on a declared host delivers through that kind's adapter: for `github`
   * (a GitHub Enterprise Server), the deliver gate's credential preflight asks gh about that host, the card names the
   * repository there, the pull request opens on it with gh's sign-in for it, and gh failing to resolve it is a refusal,
   * never a push-only delivery. A host neither the built-in table (github.com, Azure DevOps, gitlab.com,
   * bitbucket.org) nor this list names keeps the default: gh is tried, and a branch gh cannot open a pull request for
   * is delivered push-only. `PUT /settings` refuses (400) a built-in host, a duplicate, a value that is not a bare host
   * name, and a kind crew has no adapter for; it replaces the whole list, `[]` clears it.
   */
  forgeHosts?: ForgeHost[];
  /**
   * The stall watchdog's DETECTION threshold (crew#287; api-types 0.18.0 — previously a
   * daemon-local extension): minutes a run in `executing` may go without ANY engine event on the
   * daemon's relay before one synthetic `workerStalled` frame per quiet period is broadcast on
   * `/ws`. Integer 1..1440; absent = the daemon default (15). Detection never touches the run.
   */
  workerStallMinutes?: number;
  /**
   * The stall watchdog's ESCALATION threshold (crew#341; api-types 0.18.0): quiet minutes before
   * the watchdog ACTS on a detected stall (see {@link WorkerStallEscalatedFrame}). Integer
   * 0..1440; `0` = escalation OFF. **Absent = the daemon default (30 — armed)**: as of perf#4 the
   * ladder is ON by default (run 616c8661 burned a full 2h turn ceiling with the watchdog
   * detection-only; the engine's `reassignUnit` supersedes the wedged turn safely, so acting is
   * strictly better than watching). 30 leaves ~55% headroom over the slowest legitimate
   * time-to-first-output observed in the field (~19.4 min) while still recovering ~4x faster
   * than the 2h ceiling. Opt out with an explicit `0`. Values below
   * `workerStallMinutes` escalate at the detection threshold — the ladder never acts before it
   * has notified.
   */
  workerStallEscalateMinutes?: number;
  /**
   * What an armed escalation DOES (crew#341): `'reassign'` (default) recycles the wedged cursor
   * unit — the engine supersedes the stale turn, closes the worker session, bumps the
   * attempt, and re-dispatches (queued operator injects survive into the fresh turn). As of
   * perf#4 the watchdog routes the re-dispatch to a DIFFERENT seat from the run's own pool when
   * one is available (a seat that just sat silent past the escalation threshold is the last
   * seat to hand the retry to), falling back to an in-place recycle on a single-seat pool.
   * `'notify'` is the fail-loud rung — a `needsYou` `workerStallEscalated` frame + an audit
   * entry, the run untouched.
   */
  workerStallEscalateAction?: 'reassign' | 'notify';
  /**
   * Per-run budget of AUTOMATIC reassigns (crew#341): integer 1..10, default 2. Once spent, a
   * still-silent run gets `outcome: 'exhausted'` `needsYou` frames instead of further recovery —
   * a worker that wedges deterministically must reach a human, not loop through seats forever.
   * Ignored when `workerStallEscalateAction` is `'notify'`.
   */
  workerStallMaxEscalations?: number;
  /**
   * The SILENT-TURN rung of the escalation ladder (api-types 0.147.0, crew#972): minutes a seat's
   * turn may go with NO streamed output at all since its dispatch before the watchdog acts early —
   * the same action and budget as {@link workerStallEscalateMinutes}, the frame flagged
   * `silentTurn: true`. Integer 0..1440; `0` = off; absent = the daemon default (8). It applies only
   * while escalation is armed, only before the seat's first output, never once the worker returned
   * (its gate evaluation in flight) and never to a tool unit. A run whose own processes or the
   * seat's container burn CPU (a test runner, a build) is not silent, as for the ladder. Rig run
   * 115fabdb: a codex review sat 30 min with no output and ~1 s of seat CPU; pi then did it in 2.
   */
  workerSilentTurnMinutes?: number;
  /**
   * SKIN-OWNED preference blobs (crew#323). The settings store is shared: alongside the
   * engine's keys it carries the studio's own state — `studio.appearance` (accent/logo/theme),
   * `studio.notifications` (desktop-notification opt-in) — which the daemon persists and
   * returns VERBATIM without ever interpreting them.
   *
   * `PUT /settings` accepts a key matching `^studio\.[a-z][a-z0-9-]*$` whose value is
   * JSON-serializable and at most 512KB of JSON; it answers 400 naming the key otherwise.
   * Any other unrecognized key is still dropped from the patch (request bodies are
   * forward-additive, §5.1), so a skin's own state MUST ride this namespace to persist.
   */
  [key: `studio.${string}`]: unknown;
}

/**
 * The demo video's palette from the operator's studio skin (`studio.appearance`): each colour `#rrggbb`. Renderers
 * use it by default; a storyline's own brand colour or a custom video style overrides it.
 */
export interface VideoPalette {
  /** The page ground (title and end cards, the stage behind the app). */
  canvas: string;
  /** A raised surface (chips, caption band). */
  surface: string;
  /** Primary text. */
  ink: string;
  /** Secondary text. */
  ink2: string;
  /** Quiet text (kickers, counters). */
  muted: string;
  /** Hairlines and inactive progress. */
  line: string;
  /** The skin's accent, adjusted per theme and until it reads on `canvas` (≥ 3:1): chapter numbers, highlights, the cursor ring. */
  accent: string;
  /** The skin's typeface family name. */
  font: string;
  scheme: 'light' | 'dark';
}

/** `GET /appearance/video-palette` → 200. `studio-default` = no skin stored: studio's new-install look. */
export interface VideoPaletteResponse {
  source: 'studio-skin' | 'studio-default';
  theme: 'dark' | 'light' | 'wicked-light' | 'wicked-dark';
  palette: VideoPalette;
}

/**
 * `GET /settings` → 200 (api-types 0.38.0 — the body's first named type; the shape `{ settings }`
 * is unchanged since 0.1). `path` (additive; DES-L10 PR-L10-6, crew ≥ 0.7.35) is the ABSOLUTE
 * path of the settings file the daemon reads and writes (`WICKED_CREW_SYSTEM_SETTINGS` honoured),
 * so a skin names the real file instead of a guessed default. ABSENT on a daemon before the field
 * — render "the daemon's settings file", never a fabricated path.
 */
export interface SettingsResponse {
  settings: SystemSettings;
  path?: string;
}

// ── Requirements management (server-side search + overrides; crew api/requirements.ts) ──
/**
 * (0.159.0, operator ruling 2026-10-31 "validation by duplication") How many INDEPENDENT sources in
 * the repository support a requirement beyond the extractor's own statement, as `wicked-core
 * domain-graph` computed it: distinct callers (`callSites`), tests, docs that name it, and extractor
 * seats beyond the first. `validated` at 2 or more; otherwise `unconfirmed`, and `why` says what is
 * missing — show `why.text` on the item. `why.code` is one of `unindexed_file` (a file the code index
 * skipped names it, so its callers there are not counted), `dead_code`, `config_only`,
 * `single_caller`, `test_only`, `doc_only`, `extractors_only`.
 */
export interface RequirementCorroboration {
  status: 'validated' | 'unconfirmed';
  sources: number;
  callSites: number;
  tests: number;
  docs: number;
  extraExtractors: number;
  why?: { code: string; text: string };
}

/**
 * (0.164.0, operator decision 2026-11-01, wicked-core#1233) How much of a repository's product code
 * is REAL requirements: label it "23% real requirements · 4397 placeholders". (J6 M1: the minimum the graph was held
 * to is gone; an engine before J6 C3 may still send it as `minPct`.)
 *
 * - `realPct` is the real share: `floor(real * 100 / behaviorBearing)` (an older engine checked its minimum
 *   against it, floored so it never read above the minimum); 100 when
 *   `behaviorBearing` is 0 (nothing in product code to map). `real + placeholders + unmapped ===
 *   behaviorBearing`; a label that breaks either is not sent.
 * - `weightedPct` (api-types 0.208.0, wicked-crew#1530): optional confidence-weighted headline (integer 0..100) when the engine sends a usable one;
 *   the stated share stays `realPct`.
 * - `real`: behaviours resolved to a stated, sourced business rule.
 * - `placeholders`: behaviours carrying only a risk-flagged placeholder (an empty statement, a rule
 *   under the confidence threshold, one written unconfirmed). Shown in the graph as unconfirmed,
 *   NEVER counted in the real share.
 * - `unmapped`: behaviours with nothing recorded yet.
 * - `behaviorBearing`: the denominator, product code only. `notProduct` counts the behaviour-kind
 *   nodes left out because their file is a test, data, manifest or document file.
 *
 * Replaces 0.159.0's `mappedPct` / `mapped` / `resolved`, which counted placeholders as mapped (a
 * repository with 3 real requirements and 117 placeholders read "100% mapped").
 */
export interface RequirementsCoverage {
  realPct: number;
  /** (api-types 0.208.0, wicked-crew#1530) Since wicked-core#1445: optional confidence-weighted headline; the stated share stays `realPct`. */
  weightedPct?: number;
  /** (api-types 0.233.0, J6 M1) Optional: the engine's minimum, only while an engine before J6 C3 still sends one. Nothing is held to it
   *  any more; show it, if at all, as the old label's number. */
  minPct?: number;
  behaviorBearing: number;
  real: number;
  placeholders: number;
  unmapped: number;
  notProduct: number;
}

/**
 * (0.165.0) The graph a requirements page lists, as it was built. When `behind`, the header (`coverage`, the store
 * now) does not count what the list holds: say so. When this `coverage.real` is below the header's: "2,202 real
 * requirements mapped since the last graph build; build the graph to list them". With `coverage` null: "built
 * before real requirements were counted; build the graph to list the N real requirements mapped now". Otherwise
 * (only another count moved, or `real` fell): "the repository changed since this graph was built".
 */
export interface RequirementsGraphBuild {
  /** The build's generation in the store (1 = the first build; 0 = a graph persisted before the engine kept a
   *  build record). */
  generation: number;
  /** The label the build persisted; `null` when it carried none or an older engine's `mapped_pct` label. */
  coverage: RequirementsCoverage | null;
  /** True when any count of the build's label differs from the page's `coverage` (or the label is null), or
   *  (0.167.0) when the engine judged every listed row and the counted rows' verdicts are not the header's real and
   *  placeholders. False says the counts agree, not that every statement is unchanged. */
  behind: boolean;
}

/** (api-types 0.207.0, wicked-crew#1511) A requirement's business domain (wicked-core#1425). `confidence` is `null` when the engine sent none usable. */
export interface RequirementBusinessDomain {
  id: string;
  name: string;
  confidence: number | null;
}

/** (api-types 0.207.0, wicked-crew#1511) One entry of the business-domain catalog (`RequirementsPage.businessDomains`). */
export interface RequirementBusinessDomainCatalogEntry {
  id: string;
  name: string;
  purpose: string;
  /** Requirement keys the domain holds. */
  requirements: string[];
  directories: string[];
}

export interface RequirementSummary {
  key: string;
  domain: string;
  /** (api-types 0.207.0, wicked-crew#1511) The requirement's business domain; the key is OMITTED when the graph has none (never `null`), and ABSENT
   *  from a daemon whose core predates it. `domain` stays the directory. */
  businessDomain?: RequirementBusinessDomain;
  reqId: string;
  title: string;
  category: 'functional' | 'config-data';
  statement: string;
  status: string;
  risk: boolean;
  riskSource: 'operator' | 'data' | null;
  edited: boolean;
  /** (0.159.0) Validated or unconfirmed (with why). `null` on a graph built before the field;
   *  ABSENT from an older daemon. */
  corroboration?: RequirementCorroboration | null;
  /** (0.166.0) The engine would not count it a real requirement (a validated requirement, or a business rule at or
   *  above the resolve threshold, 0.75): a placeholder, unconfirmed whatever its corroboration says. (0.167.0) The
   *  engine's own verdict when it gives one, else read off the document. ABSENT from an older daemon. */
  placeholder?: boolean;
  /** (0.167.0) The coverage share does not count this row, and why: its unit is not a behaviour (`structural`, a
   *  TypeScript shape or signature), is outside product code (`not_product`), or is no longer indexed (`unindexed`).
   *  Such a row is neither a real requirement nor a placeholder of the header's (its `placeholder` says only whether
   *  a rule was stated there), sorts after them, and carries
   *  `corroboration: null` (a type has no callers; "dead code" would be wrong). `null` when it counts or the engine
   *  does not say; ABSENT from an older daemon. */
  uncounted?: 'structural' | 'not_product' | 'unindexed' | null;
  /** (0.197.0) The code does not meet this requirement, and how (operator ruling 2026-11-06; e.g. "the loop starts
   *  at index 1, so it skips the first element"): a finding shown beside it. The requirement still counts as real.
   *  `null` when none was found or the engine does not say; ABSENT from an older daemon. */
  codeMismatch?: string | null;
}

/** (0.197.0) How old the code behind the listed build is (operator ruling 2026-11-06): "Built from code N commits old
 *  (date)". Counted by the engine with git in the REGISTERED checkout. `basis` `'build'`: the build recorded the
 *  commit; `'index'`: an older build, so the store's indexed commit now. `commitsBehind` and `builtAt` are `null`
 *  when the checkout does not hold that commit (unknown, never 0). */
export interface RequirementsCodeDrift {
  builtFromCommit: string;
  builtAt: string | null;
  basis: 'build' | 'index';
  commitsBehind: number | null;
  headCommit: string | null;
}

// (api-types 0.233.0, J6 M1) RequirementsMinimum, RequirementsMinimumBody and RequirementsMinimumResponse are gone with
// `PUT /repos/:id/requirements/minimum`.

export interface RequirementDetail extends RequirementSummary {
  description: string;
  notes: string;
  sourceTitle: string;
  ruleCount: number;
  componentCount: number;
  validationCount: number;
  errorPathCount: number;
  businessRules: unknown[];
  legacyComponents: unknown[];
  /** (crew#1699, wicked-core-ts >= 0.15.48) The requirement's code links, typed, from the engine's `SatisfiedBy`
   *  edges (wicked-core#1483): the source for code links (`legacyComponents` is the document's untyped list). Empty
   *  when no code target remains (a row flagged `uncounted: 'unindexed'`); `null` when the engine does not say (an
   *  older engine); ABSENT from an older daemon. */
  components?: RequirementComponent[] | null;
}

/** (crew#1699) One code link of a requirement. `symbolId` is the estate SymbolId (deep-link key); `kind` the node
 *  kind label (`Function`, `Method`, or an `Other` tag); `confidence` the edge's (1.0 for the builder's own link,
 *  0.5 for an older build's name-resolved one). */
export interface RequirementComponent {
  symbolId: string;
  name: string;
  file: string;
  kind: string;
  confidence: number;
}

export interface RequirementsPage {
  total: number;
  corpus: number;
  offset: number;
  limit: number;
  items: RequirementSummary[];
  /** Which source served the corpus: the live estate store, or the evidence-gated
   *  `requirements_graph.json` snapshot, which can lag it by hours (FINDING-065). */
  source: 'store' | 'artifact';
  /**
   * Keys in `requirements_overrides.json` that matched NO requirement in the corpus. Operator
   * edits are keyed by `domain::reqId` whatever the source (older daemons serving `'store'` keyed
   * them by SymbolId). The engine keeps a requirement's id across builds, so a key stops matching
   * when its requirement is retired or its domain regrouped. Non-zero means edits exist that no
   * row is showing — re-apply or delete the stale keys.
   */
  orphanedOverrides?: number;
  /** (0.159.0; real requirements since 0.164.0) The graph's coverage label; `null` when absent, an
   *  older engine's `mapped_pct` label, or one its counts do not support; ABSENT from an older
   *  daemon. */
  coverage?: RequirementsCoverage | null;
  /** (api-types 0.207.0, wicked-crew#1511) The business-domain catalog of the whole corpus (not the query's subset); ABSENT when the graph carries none
   *  or from an older daemon. */
  businessDomains?: RequirementBusinessDomainCatalogEntry[];
  /**
   * (0.165.0) Which build the rows are. The list is the last graph BUILD; `coverage` counts the store NOW,
   * which moves on when a run maps more without building (on an engine before J6 v3: stopped at its repeat ask,
   * or below the minimum, where the build refused). `null` when the engine does not say; ABSENT from an older daemon.
   */
  graphBuild?: RequirementsGraphBuild | null;
  /** (0.159.0) How many requirements of the whole corpus are validated / unconfirmed. (0.167.0) Rows the share does
   *  not count are in neither. */
  corroboration?: { validated: number; unconfirmed: number };
  /**
   * (0.167.0) Rows of the whole corpus the coverage share does not count (items with `uncounted`), split stated /
   * placeholder: why the list holds more rows than the header. When this is not `null` and `graphBuild.behind` is
   * false, the rows that are neither placeholders nor uncounted number exactly `coverage.real`. `null` when the engine
   * did not judge every row (an older engine, a build before it recorded each row's unit, a malformed verdict): those
   * rows are read off the document, and there is no such claim. ABSENT from an older daemon.
   */
  uncounted?: { stated: number; placeholders: number } | null;
  /** (0.167.0) How many rows of the whole corpus are in each category, so a client can leave out an empty filter.
   *  ABSENT from an older daemon. */
  categories?: { functional: number; configData: number };
  /** (0.197.0) How old the code behind the listed build is; `null` when the engine does not say. ABSENT from an older
   *  daemon. */
  codeDrift?: RequirementsCodeDrift | null;
  /** (0.197.0) Rows of the whole corpus whose code does not meet them (`?mismatch=yes` lists them). ABSENT from an
   *  older daemon. */
  mismatches?: number;
  /** (api-types 0.232.0, J6 K1) The domain model (schema 1.2.0) the rows come from: its statements, rule groups,
   *  follow-ups and targets. Present only when the repository's model is a 1.2.0 one. */
  model?: DomainModel;
}

/** (api-types 0.232.0, J6 K1) Lines a claim cites: inclusive, 1-based. */
export interface DomainRange {
  file: string;
  from: number;
  to: number;
}

/** (api-types 0.232.0) A person's ruling, as the model shows it while it applies. */
export interface DomainRuling {
  action: 'confirm' | 'reject';
  by: string;
  /** Unix seconds. */
  at: number;
  note?: string;
}

/** (api-types 0.232.0) One claim of a statement. `when` / `unless` name the condition claims (by `i`) it depends on. */
export interface DomainClaim {
  i: number;
  type: string;
  text: string;
  when?: number[];
  unless?: number[];
  of?: number | null;
  ranges: DomainRange[];
  guardRanges?: DomainRange[];
}

/**
 * (api-types 0.232.0) One stated decision. `status`: `Checked` (a second seat confirmed it against the code), `open`
 * (not confirmed: see its follow-up), `confirmed` (a person confirmed it) or `stale` (the code changed since; the next
 * run checks it again). A rejected statement is not here: it is under its target's `rejected`.
 */
export interface DomainStatement {
  id: string;
  /** What a ruling names ({@link DomainRulingBody.expect}). */
  key: string;
  /** The requirement the statement is a rule of (`<domain>::<reqId>`, the list's `key`). (api-types 0.234.0,
   *  garden#1545) `null` when no requirement holds it: no sentence of a business group cites it, shown or withheld
   *  only because the code changed since (a housekeeping group does, only a sentence the writer's check withheld
   *  does, or none does). It is still a statement: a group cites it and a ruling names its key. */
  requirementKey: string | null;
  status: 'Checked' | 'open' | 'confirmed' | 'stale';
  text: string;
  /** Its anchor names a repository-relative file and positive lines (core does not check each claim's lines, nor
   *  the file's length). */
  located: boolean;
  /** The id of the target it was stated for; `null` when the writer named none. */
  target: string | null;
  /** `file#La-Lb` of its anchor, or null. */
  sourceRef: string | null;
  claims: DomainClaim[];
  checkedBy: 'codex' | 'you' | null;
  ruling: DomainRuling | null;
}

/** (api-types 0.232.0) A sentence of a rule group, citing the statements it rests on (by id). */
export interface DomainGroupSentence {
  id: string;
  text: string;
  cites: string[];
}

/** (api-types 0.232.0) A sentence the check could not support: kept out of the group, with why. */
export interface DomainWithheldSentence extends DomainGroupSentence {
  reason: string;
}

/** (api-types 0.232.0) Plain-words sentences over Checked statements. Business groups first, housekeeping last. */
export interface DomainRuleGroup {
  id: string;
  title: string;
  /** The program, job or module it is about. */
  area: string;
  kind: 'business' | 'housekeeping' | string;
  rule: DomainGroupSentence | null;
  details: DomainGroupSentence[];
  withheld: DomainWithheldSentence[];
  /** A statement it cites went stale. */
  stale: boolean;
}

/** (api-types 0.232.0) What a person should look at, with the action that settles it. */
export interface DomainFollowup {
  id: string;
  n: number;
  /** `flagged` / `open` (a statement: Confirm or Reject), `refused` (an unaccounted target: Confirm its lines make no
   *  business decision), `scope` (a phrase that matched nothing). */
  kind: string;
  statement: string | null;
  target: string | null;
  where: { file: string; lines: [number, number] } | null;
  /** What is not known. */
  unknown: string;
  /** What to check. */
  check: string;
  ruling: DomainRuling | null;
}

/** (api-types 0.232.0) A statement a person rejected: out of the model, kept here so the reject can be undone. */
export interface DomainRejectedStatement {
  id: string;
  key: string;
  text: string;
  ruling: DomainRuling;
}

/** (api-types 0.232.0) A unit or line range in scope, and whether its lines are accounted for. */
export interface DomainTarget {
  id: string;
  file: string;
  lines: [number, number];
  /** What a ruling names ({@link DomainRulingBody.expectTarget}). */
  targetHash: string;
  accounted: boolean;
  stale: boolean;
  statements: string[];
  rejected: DomainRejectedStatement[];
  /** Why the writer left its lines unaccounted. */
  unaccountedReasons: string[];
  ruling: DomainRuling | null;
}

/** (api-types 0.232.0, J6 K1) The domain model of a repository (schema 1.2.0), read from its estate store. */
export interface DomainModel {
  schemaVersion: string;
  /** `open` counts open and rejected statements (a reject waits for the next run). */
  accounting: { targets: number; accounted: number; open: number; stale: number };
  /** Every statement: the requirements' first, then (api-types 0.234.0, garden#1545) the ones no requirement holds
   *  (`requirementKey: null`). */
  statements: DomainStatement[];
  ruleGroups: DomainRuleGroup[];
  followups: DomainFollowup[];
  targets: DomainTarget[];
  /** Unix seconds; null when the build did not say. */
  builtAt: number | null;
}

/**
 * (api-types 0.232.0, J6 K1) Body for `POST /repos/:id/requirements/rulings`: a person's Confirm or Reject on an open
 * statement (`statement` + `expect`), or Confirm on an unaccounted target (`target`). `expectTarget` is the target's
 * `targetHash` as read; a reject needs a `note` (what is wrong, 1–2000 chars).
 */
export interface DomainRulingBody {
  statement?: string;
  target?: string;
  /** The statement's `key`. */
  expect?: string;
  expectTarget: string;
  action: 'confirm' | 'reject';
  note?: string;
}

/** (api-types 0.232.0) `POST /repos/:id/requirements/rulings`'s 200: saved, and the model rebuilt. */
export interface DomainRulingResponse {
  ruling: DomainRuling & { subject: 'statement' | 'target'; id: string };
  /** The rebuilt model's counts; `rebuilt: false` with `error` when the ruling was saved but the rebuild failed. */
  build: { rebuilt: true; accounting: DomainModel['accounting'] } | { rebuilt: false; error: string };
}

/**
 * `GET /repos/:id/requirements` answer when the repository's `requirements_graph.json` has not been
 * generated (0.154.0). A state, not a refusal: `code` is the discriminator a client matches on, and
 * `workflow` names the preset that generates the graph (its last step runs `wicked-core domain-graph`).
 * Sent with status 200 after crew 0.18.20 (studio#986), so the route's 200 body is
 * `RequirementsPage | RequirementsNotGenerated`, told apart by `code === 'notGenerated'`; an older daemon
 * sends this body with a 404. `error` stays for those older readers. A 404 on the route now means only an
 * unknown repository, and carries no `code`.
 */
export interface RequirementsNotGenerated {
  error: string;
  code: 'notGenerated';
  workflow: string;
  /**
   * (api-types 0.163.0, domain-graph-3; real requirements since 0.164.0) How far the repository
   * is ("23% real requirements · 4397 placeholders"): present when the repository has a store to count.
   * (api-types 0.233.0, J6 M1) `minPct`, when an engine before J6 C3 still sends it, is that engine's old target; nothing is held to it.
   */
  coverage?: RequirementsCoverage;
}

export interface RequirementPatch {
  title?: string;
  notes?: string;
  status?: 'active' | 'deprecated' | 'review';
  risk?: boolean;
}

// ── Blast radius (wicked-estate blast-radius --json via crew) ──
/** crew#1555: studio can delete its hand-declared subset. Freshness is merged across pages by crew, crew#1556. */
export interface BlastRadiusFreshness {
  commits_behind?: number | null;
  indexing?: string[];
  roots?: unknown[];
  stale_files?: Array<{ file: string; status: 'modified' | 'deleted' }>;
  /** Per-page counts summed; a file spanning pages counts once per page (crew#1556). */
  stale_files_total: number;
  /**
   * (crew#1797) Project blast radius only: `stale_files_total` may still count files of a repository that left the
   * project and has not been refreshed since, because a page's stale-file evidence was cut to fit estate's reply budget.
   * The total is then at most this many. ABSENT when the total is exact.
   */
  stale_files_total_partial?: true;
  unindexed_files?: number | null;
  checked_files: number;
  not_file_backed: number;
}

export interface BlastRadius {
  target: string;
  /** crew#1555: estate's depth and drift; studio can delete its hand-declared subset. */
  dependents: Array<{
    id: string; name: string; kind: string; file: string; line: number;
    /** Hops from the target; 1 = direct dependent. */
    depth?: number;
    stale?: 'modified' | 'deleted';
    via_crossing?: string | null;
    /** (crew#1714, wicked-estate >= 0.35.10) The edges from this row to the target or to rows exactly one
     *  ring in (`depth - 1`), at most 3; `via_omitted` counts the rest. ABSENT from an older estate. */
    via?: ProjectGraphVia[];
    via_omitted?: number;
  }>;
  /** crew#1555: false means no symbol by that name. */
  resolved?: boolean;
  freshness?: BlastRadiusFreshness;
  next_cursor?: string | null;
  page?: { from: number; count: number; total: number };
  /**
   * References to the target that no resolver bound (ENGINE-CONTRACT §2.1). Repeat call-sites of
   * an already-bound relationship are NOT counted, so 0 is a legitimate value for a fully-resolved
   * hot symbol. When non-zero, an empty `dependents` still never means "safe".
   */
  unresolved: number;
  /**
   * Completeness causes from estate (wicked-estate#222, estate >= 0.18.0; api-types 0.91.0, crew#751),
   * ABSENT on an older estate. `depth_horizon_reached`: the depth horizon stopped the walk with
   * dependents beyond it; `node_cap_reached`: the node budget dropped reachable nodes;
   * `searched_depth`: the horizon that applied (re-ask with a larger one); `truncated_dependents`:
   * rows estate had but cut to fit its output budget. Any of them set ⇒ `dependents` is partial.
   */
  depth_horizon_reached?: boolean;
  node_cap_reached?: boolean;
  searched_depth?: number;
  truncated_dependents?: number;
}

/**
 * An open elicitation as `GET /runs/:id/elicitation` returns it (DES-002). A run that exists with nothing open
 * answers `200` with a JSON `null` body (after crew 0.18.20, studio#984; a 404 before); a 404 now means only that the run
 * does not exist. So the route's body is `ElicitationInfo | null`.
 */
export interface ElicitationInfo {
  runId: string;
  elicitationId: string;
  message: string;
  /** Ordered set of valid responses; `null` means free-text. */
  options: string[] | null;
  /**
   * (C3, api-types 0.83.0) The index into `options` the producer of the options recommends —
   * relayed from the engine's `elicitationCreated.recommended`, kept only when it names one of
   * `options`. ABSENT ⇒ nothing is preselected (and a skin's Enter stays inert until a choice has
   * focus, DESIGN-interaction rule 6).
   */
  recommended?: number;
  /**
   * (ask) Who asked, relayed from the engine's additive `elicitationCreated` fields for a seat's
   * MCP `ask` question: `source: "ask"`, the asking unit's `ord` and dispatch `attempt`, and the
   * `seat` key that asked (the roster instance, e.g. `pi`, `codex#2`). ABSENT for every other
   * producer and on an engine that predates them; a skin then names the seat running the run's
   * current step.
   */
  source?: 'ask';
  ord?: number;
  attempt?: number;
  seat?: string;
  /**
   * (api-types 0.158.0, guided asks) The person may pick SEVERAL of `options`: at least `min`, at most `max`
   * (both always set, `1 <= min <= max <= options.length`). Answer it with `content: {values}`; the engine records
   * the picks as a JSON array in `options` order. ABSENT on a single-choice or free-text question and on an older
   * daemon.
   */
  multi?: ElicitationMulti;
  receivedAt: string;
}

/** (api-types 0.158.0) How many of a multi-select elicitation's options an answer picks. */
export interface ElicitationMulti {
  min: number;
  max: number;
}

/**
 * `POST /runs/:id/elicitation` body. `content` is required for accept, absent otherwise: `{response}` answers a
 * free-text or single-choice question (one of `options`); `{values}` (api-types 0.158.0) answers a multi-select one
 * ({@link ElicitationInfo.multi}): distinct entries of `options`, `min..=max` of them. Crew answers 400 to `values` on
 * a question that is not multi-select, and to `response` on one that is.
 */
export interface ElicitationResponse {
  elicitationId: string;
  action: 'accept' | 'decline' | 'cancel';
  content?: { response: string } | { values: string[] };
}

// ── Guided asks (api-types 0.158.0; design DES-GUIDED-CHAT) ─────────────────────────────────────────────────────
//
// ONE typed shape for every question a person answers inline: an engine gate, a seat's or MCP server's elicitation,
// a power-mode pause, a plugin's proposal, a studio setup step. It is a RENDERING contract: the wire shapes that
// exist stay as they are and map onto it (GateInfo.choices + recommended + gateKind → `choose`; ElicitationInfo
// options/multi → `choose` / `pick` / `text`), and every answer still goes through its host's own route
// (`POST /runs/:id/gate` with a GateDecision, `POST /runs/:id/elicitation`, …). Governance is the host's: an ask
// never widens who may answer, and a gate's ask is always `answeredBy: 'person'`.

/** The six ways a person answers. */
export type AskKind =
  /** Yes / no (two options; picking one is the answer). */
  | 'confirm'
  /** Choose one of 2..n options. */
  | 'choose'
  /** Pick several (`multi` bounds). */
  | 'pick'
  /** Short text. */
  | 'text'
  /** A point on a scale (named steps, or a number range). */
  | 'scale'
  /** Confirm, with a required reason (a danger move: stop, reject, skip QE, override). */
  | 'confirm_reason';

/** Which route answers the ask. */
export type AskHost = 'gate' | 'elicitation' | 'chat' | 'learn' | 'plugin' | 'power';

/** One option of a `confirm` / `choose` / `pick` / `confirm_reason` ask. */
export interface AskOption {
  /** Stable within the ask. */
  id: string;
  /** What the person reads (and the voice vocabulary). */
  label: string;
  /** One line under the label. */
  sub?: string;
  /** What happens if this option is taken, shown while it is hovered or selected ("If you choose this: …"). */
  consequence?: string;
  /** The wire answer: a gate action token, an elicitation option, a pause decision. */
  token: string;
  tone?: 'primary' | 'neutral' | 'danger';
  /** The engine's (or producer's) recommendation: marked, and preselected unless the host says otherwise. */
  recommended?: boolean;
  /** Taking it asks for a reason first (kept with the record). */
  needsReason?: boolean;
  /** Shown but not choosable; the string says why ("Frozen: nothing merges there"). */
  disabled?: string;
  /** A small tag ("default", "current release"). */
  meta?: string;
}

/** A named-step scale, or a number range. */
export type AskScale =
  | { steps: string[]; consequences?: string[] }
  | { min: number; max: number; step: number; labels: [string, string] };

export interface Ask {
  /** Gate: `<runId>:<ord>`; elicitation: its `elicitationId`; otherwise the host's own id. */
  id: string;
  host: AskHost;
  /** Who asks, in words ("Codex asks", "The engine asks"). */
  from: { kind: 'engine' | 'seat' | 'plugin' | 'studio'; id: string; label: string };
  /** One sentence, a question. */
  prompt: string;
  /** One line under the question. */
  detail?: string;
  kind: AskKind;
  options?: AskOption[];
  /** `pick`: how many (defaults: 1 and every option). */
  multi?: { min?: number; max?: number };
  /** Preselected: an option id (`choose` / `confirm`), option ids (`pick`), a step index or value (`scale`). */
  default?: string | string[] | number;
  scale?: AskScale;
  text?: { placeholder?: string; maxChars?: number; optional?: boolean };
  /** A follow-up shown in the same card once the first part is answered (pick the steps, then say what). */
  then?: Ask;
  /** A gate is always `'person'`. */
  answeredBy: 'person' | 'any';
  /** The answer waits this long, with Undo, before it is sent (a gate: 10 000). */
  undoMs?: number;
  /** The answered line: `{label}`, `{labels}` and `{text}` are filled ("You chose: {label}"). */
  record: string;
}

/** What a person answered: the host turns it into its own wire body. */
export interface AskAnswer {
  askId: string;
  /** `confirm` / `choose` / `confirm_reason`: the option taken. */
  option?: string;
  /** `pick`: the options picked, in the ask's order. */
  options?: string[];
  /** `text`, and a `then` text. */
  text?: string;
  /** `scale`: the step index or value. */
  value?: number;
  /** A `needsReason` option's reason. */
  reason?: string;
}

// ── Inventory claims (wicked-crew#721) — whether each enumerating step's list is complete ──

/**
 * How fully an enumerating step's source answered (wicked-garden `core/refs/inventory-report.md`).
 * `unknown` is crew's own reading of a block that does not parse, or has a required field missing
 * or misshapen: it never reads as `full`.
 */
export type InventoryAnswered = 'full' | 'partial' | 'none' | 'unknown';

/**
 * One `wicked-inventory` block a step ended its reply with: where it listed from, how fully the
 * source answered, how many it listed, the total the source reported (`null` when it reports
 * none) and what it could not read. A `full` its own numbers contradict reads `partial`, with the
 * contradiction added to `unread`.
 */
export interface InventoryClaim {
  source: string | null;
  answered: InventoryAnswered;
  listed: number | null;
  expected: number | null;
  unread: string[];
}

/** One unit of a run that claimed an inventory. */
export interface RunInventoryUnit {
  ord: number;
  unitId: string;
  claims: InventoryClaim[];
}

/**
 * `GET /runs/:id/learnings` — what a run proposed to the approve queue (run learnings, crew src/learnings).
 * Every learning is a `memory` proposal attributed to the run (`provenance.run_id`); nothing is used until a
 * person approves it on the Memory page. `distilling` is true while the run's distil seat (one cheap seat
 * that did not build the run) is still reading its evidence.
 */
export interface RunLearningsResponse {
  runId: string;
  proposed: number;
  pending: number;
  approved: number;
  rejected: number;
  distilling: boolean;
  items: Array<{
    /** The proposal id (approve or reject it through `/proposals/:id/*`). */
    id: string;
    state: string;
    /** `gotcha` | `decision` | `pattern` | `steering`, as filed. */
    capture: string | null;
    content: string;
    /** Who worded it: `crew` (from the run's record) or the distil seat. */
    agent: string | null;
    /** Unix seconds. */
    createdAt: number | null;
  }>;
}

/** (0.155.0) The in-flight check's verdict on a working step. */
export type UnitInspectVerdict = 'progressing' | 'looping' | 'stuck' | 'wasteful';
/** (0.155.0) The one action a check recommends; the person chooses, nothing is done for them. */
export type UnitInspectAction = 'let_run' | 'steer' | 'stop';

/** (0.155.0) Crew's own deterministic reading of a working step's newest attempt (crew src/inspect/reading.ts). */
export interface UnitInspectReading {
  ord: number;
  attempt: number;
  startedAt: number | null;
  elapsedMs: number | null;
  calls: number;
  openCalls: Array<{ tool: string; target: string | null; forMs: number }>;
  byKind: Record<string, number>;
  edits: Array<{ path: string; count: number }>;
  said: { deltas: number; chars: number; lastAt: number | null; newest: string | null };
  usage: { inputTokens: number; outputTokens: number; costUsd: number | null; source: 'live' | 'final' } | null;
  lastSignAt: number | null;
  verdict: UnitInspectVerdict;
  evidence: string[];
  doing: string | null;
  action: UnitInspectAction;
  note: string | null;
}

/**
 * (0.155.0) One "Is this going well?" check on a working step (`POST /runs/:id/units/:ord/inspect`). A seat that is not
 * the step's own reads the step's record (one read-only `inspect-unit` run, bounded by time and budget) and answers;
 * when none can, or it fails, times out or reaches its budget, `source: 'crew'` and `why` says so and the answer is
 * crew's own reading. It never steers, stops or edits the run it looks at.
 */
export interface UnitInspection {
  id: string;
  runId: string;
  ord: number;
  attempt: number;
  state: 'checking' | 'done';
  /** The actor id who asked. */
  requestedBy: string;
  /** Unix ms. */
  requestedAt: number;
  finishedAt: number | null;
  /** The step's own seat. */
  workerSeat: string | null;
  /** The seat that checked (never the step's own); null when none could. */
  seat: string | null;
  /** The check's own run (workflow `inspect-unit`); null when none was launched. */
  checkRunId: string | null;
  source: 'seat' | 'crew' | null;
  why: string | null;
  verdict: UnitInspectVerdict | null;
  /** What the step is doing, one sentence. */
  doing: string | null;
  /** Roughly how far along it is (the seat's estimate), one sentence. */
  progress: string | null;
  evidence: string[];
  action: UnitInspectAction | null;
  /** For `action: 'steer'`: the note it suggests sending the step's seat (the person may edit it before sending). */
  note: string | null;
  reading: UnitInspectReading;
  /** What the check itself spent, when its seat reported it. */
  cost: { inputTokens: number; outputTokens: number; costUsd: number | null } | null;
}

/** (0.155.0) `POST /runs/:id/units/:ord/inspect` → 202. 403 for anyone but a human operator; 409 `not_working` when the
 *  step is not working now. A check already running on the step is answered as it is. */
export interface UnitInspectionResponse {
  inspection: UnitInspection;
}

/** (0.155.0) `GET /runs/:id/units/:ord/inspections`: the step's checks, newest first. */
export interface UnitInspectionsResponse {
  inspections: UnitInspection[];
}

/** (0.155.0) `/ws` frame: a check started, its budget moved, or it answered. */
export interface UnitInspectionEvent {
  type: 'unitInspection';
  session: string;
  ord: number;
  inspection: UnitInspection;
}

/**
 * `GET /runs/:id/inventory` (404 for an unknown run). `complete` is true only when at least one
 * unit claimed an inventory, every claim is `full` and every finished unit's output was readable;
 * a unit whose output could not be read is listed in `unreadUnits`. `readable: false` when the
 * adapter keeps no transcripts (then `units` and `unreadUnits` are empty).
 */
export interface RunInventoryResponse {
  runId: string;
  readable: boolean;
  complete: boolean;
  units: RunInventoryUnit[];
  unreadUnits: string[];
}

// ── Presets (DES-TEAMING-002 §8.4, seam C2) — saved phase selections ──────────

/**
 * One plan step: the catalog entry it instantiates (`understand`, `build`, …), its phase id,
 * and the step fields the catalog lets a step set (`gate`, `validator_pin`, `depends_on`, …).
 * The engine validates it (`plan::compose`); unknown keys are refused there.
 */
export interface PresetStep {
  catalog: string;
  id: string;
  /** (crew#928, wicked-core#854) The step changes no file in the run's tree; see
   *  {@link TeamPlanStep.writes_nothing}. */
  writes_nothing?: boolean;
  /** (api-types 0.192.0, DES-CATALOG-002 §5.2) The gate rubric this step is judged by (`parity`, `cited-findings`,
   *  `fidelity-to-source`): core expands it into the step's instructions and refuses an unknown or misplaced one. */
  rubric?: string;
  [k: string]: unknown;
}

/**
 * A preset (`GET /presets`, `PUT /presets/:name`): a named phase selection stored in the core
 * store. A launch's `workflow` names one (`POST /runs {workflow}`); a project-scoped preset
 * shadows a global one of the same name for that project. Built-ins carry
 * `created_by: "builtin"` and cannot be deleted.
 */
export interface Preset {
  name: string;
  /** `"global"` or `"project:<id>"`. */
  scope: string;
  steps: PresetStep[];
  /** `"builtin"` for a seeded built-in; otherwise the writing surface. */
  created_by: string;
  /** Unix millis. */
  updated_at: number;
  /**
   * A machine-owned preset (`chat`, `onboarding`, …): keep it off delivery surfaces and the work-mode
   * selector. The preset's half of the one name-keyed classification that stamps
   * `WorkflowDef.is_system` and `run_identity.system` (DES-TEAMING-002 §11.3). The daemon stamps it
   * on every preset it serves (api-types 0.48.0); absent from an older daemon.
   */
  system?: boolean;
  /**
   * (api-types 0.123.0; DES-CHAT-FIRST-001 C2, wicked-core-ts after 0.12.1) A short display name,
   * set by the engine on a built-in row (`created_by: "builtin"`). Absent on a saved preset —
   * including a project row that shadows a built-in's name — and from an older engine: list it by
   * `name`.
   */
  title?: string;
  /** (api-types 0.123.0, C2) One line on what the preset does. Absent as {@link Preset.title} is. */
  summary?: string;
  /** (api-types 0.123.0, C2) 2–4 short phrases saying when to pick it. Absent as {@link Preset.title} is. */
  use_when?: string[];
  [k: string]: unknown;
}

/** `PUT /presets/:name` body. `projectId` absent ⇒ a global preset. */
export interface PutPresetBody {
  steps: PresetStep[];
  projectId?: string;
}

/** `GET /presets` (`?projectId=`) — the presets a launch in that project sees, by name. */
export interface PresetListResponse {
  presets: Preset[];
}

/** `GET /presets/:name`, `PUT /presets/:name`. */
export interface PresetResponse {
  preset: Preset;
}

// ── The workflow catalog (api-types 0.168.0, lane wf-catalog) ───────────────────────────────────

/** A catalog category id. `yours` is listed only when the operator has saved presets. */
export type WorkflowCatalogCategoryId = 'create' | 'resolve' | 'analyze' | 'test' | 'more' | 'yours';

/** One category of the catalog, in display order, with its ordered subcategories (`[]` for `more` and `yours`). */
export interface WorkflowCatalogCategory {
  id: WorkflowCatalogCategoryId;
  title: string;
  /** One line under the heading. */
  summary: string;
  subcategories: { id: string; title: string }[];
}

/** What a catalog entry needs before it can start. */
export type WorkflowCatalogNeed = 'repo' | 'project' | 'running_app' | 'requirements' | 'document' | 'runs' | 'nothing';

/** One field the launch asks for, in order. */
export interface WorkflowCatalogInput {
  id: string;
  label: string;
  kind: 'text' | 'repo' | 'project' | 'url' | 'requirements' | 'seats';
  required: boolean;
}

/**
 * How a client starts an entry: `run` = `POST /runs {workflow}`; `demo` = `POST /projects/:id/demo`;
 * `compose` = `POST /projects/:id/product/compose` (draft epics); `document` = a new interactive document
 * of that style (its draft run); `chat` = a chat on its own page; `none` = nothing to launch (coming soon).
 * (api-types 0.187.0, additive) `app` = a new app by chat: `POST /apps` in the project, then the words as its
 * first turn, `POST /apps/:app/turns` (DES-APPS-001 §6.2); offered only where `GET /health.capabilities.apps.turns`
 * is true; `repo` = register a repository, which onboards it (`POST /repos`; studio's Add a repository). A
 * client that does not know a kind shows the entry and does not start it.
 */
export type WorkflowCatalogLaunch =
  | { kind: 'run'; workflow: string }
  | { kind: 'demo' }
  | { kind: 'compose' }
  | { kind: 'document'; style: 'web' | 'doc' | 'ppt' | 'brochure' }
  | { kind: 'chat' }
  | { kind: 'app' }
  | { kind: 'repo' }
  | { kind: 'none' };

/** The requesting operator's use of an entry (scope: {@link WorkflowCatalogResponse.usage}). */
export interface WorkflowCatalogUsage {
  /** Runs this operator launched under the entry's workflow (a retry is not a new launch). */
  launches: number;
  /** ISO 8601 launch time of the newest such run, or null. */
  lastUsedAt: string | null;
  /** Median wall time in minutes of those runs that COMPLETED, or null when none did. */
  medianMinutes: number | null;
}

/** One card of the catalog. */
export interface WorkflowCatalogEntry {
  /**
   * Unique, opaque card id. For `launch.kind === 'run'` it is `launch.workflow`, prefixed `run:` when a non-run
   * card already holds that id (a saved preset called `presentation`). Launch by `launch.workflow`, never by `id`.
   */
  id: string;
  category: WorkflowCatalogCategoryId;
  /** A subcategory id of its category, or null. */
  subcategory: string | null;
  title: string;
  /** What it does, one line. */
  summary: string;
  /** What you get, one line. */
  outcome: string;
  /** 0–4 short phrases saying when to pick it. */
  useWhen: string[];
  needs: WorkflowCatalogNeed[];
  inputs: WorkflowCatalogInput[];
  /** Static hint in minutes `[low, high]` from observed runs; null = not known. */
  typicalMinutes: [number, number] | null;
  /** Relative cost hint (agent phases and seats); null = not known. */
  cost: 'low' | 'medium' | 'high' | null;
  /** Shown as chips; searchable. */
  tags: string[];
  /** Searchable only. */
  synonyms: string[];
  status: 'available' | 'coming_soon' | 'unavailable';
  /** Why coming soon or unavailable; null when available. */
  statusNote: string | null;
  launch: WorkflowCatalogLaunch;
  /** The workflow requires QE acceptance before it delivers. */
  requiresQe: boolean;
  delivers: 'pr' | 'document' | 'video' | 'report' | 'answer' | 'none';
  /** Where the definition lives: the engine's built-in preset, a crew workflow, the operator's saved preset, studio's own flow, or none yet. */
  source: 'builtin' | 'crew' | 'saved' | 'studio' | 'none';
  usage: WorkflowCatalogUsage;
}

/**
 * `GET /workflows/catalog[?projectId=]` (api-types 0.168.0): the workflows as a categorised catalog with
 * the requesting operator's usage, derived from the runs the daemon already records (the `run.launched`
 * trail's principal, the run's resolved workflow). Additive: `GET /workflows` is unchanged.
 */
export interface WorkflowCatalogResponse {
  categories: WorkflowCatalogCategory[];
  /** By category order, then subcategory order, then catalog order. */
  entries: WorkflowCatalogEntry[];
  /** "Your top": up to 6 available entry ids with launches, by launches then most recent. */
  top: string[];
  usage: {
    /** `operator`: every run this principal launched; `project`: only those filed in `projectId`. */
    scope: 'operator' | 'project';
    projectId: string | null;
    /** The principal the usage is for (`Actor.id`; `local` on a loopback daemon). */
    actorId: string;
    /** Runs counted across every entry. */
    launches: number;
  };
}

// ── The workflow catalog, v2: by verb (api-types 0.192.0, DES-CATALOG-002 §4) ───────────────────────────────────────
//
// `GET /workflows/catalog?v=2[&projectId=]` (advertised by `GET /health.capabilities.workflowCatalogV2`). Without `v=2`
// the route answers v1 exactly as before: every v1 type and union above is unchanged.

/** A v2 category: the ten verbs, plus `yours` (saved presets and unseeded served workflows, when any). */
export type CatalogCategoryV2Id =
  | 'plan' | 'build' | 'test' | 'investigate' | 'analyze' | 'judge' | 'create' | 'estimate' | 'organize' | 'improve' | 'yours';
export type CatalogRelease = '1.0' | '1.1' | '1.2' | 'deferred' | 'as-is';
/** v2-only: v1's {@link WorkflowCatalogInput.kind} is not widened. A client that meets a kind it does not know shows
 *  the card as "Needs a newer studio" and never starts it. */
export type CatalogInputKindV2 = 'text' | 'repo' | 'project' | 'url' | 'requirements' | 'seats' | 'documents' | 'sources';
export type CatalogNeedV2 = 'repo' | 'project' | 'running_app' | 'requirements' | 'documents' | 'sources' | 'runs' | 'nothing';
/** What checks a card's work (DES-CATALOG-002 §5). DERIVED from the composed plan and its instruments, never typed. */
export type CatalogGateId =
  | 'qe-acceptance' | 'parity' | 'cited-findings' | 'fidelity-to-source' | 'proposal-only'
  | 'evidence-floor' | 'install-consent' | 'walkthrough' | 'pick' | 'draft-floor' | 'traces-to-requirements' | 'review';

/** One field a card or option takes before it starts. */
export interface CatalogInputV2 {
  id: string;
  label: string;
  kind: CatalogInputKindV2;
  required: boolean;
}

/** What one card, or one of its options, resolves to: every field studio renders and every field a launch checks. */
export interface CatalogResolved {
  launch: WorkflowCatalogLaunch;
  /** The framing line crew puts first in the brief for this option (derived server-side; a client never sends it). */
  brief: string | null;
  compose: { level: 'epics' | 'stories' | 'tasks' } | null;
  /** An option whose launch or compose level differs from the default option's (so its gate, needs and delivers may). */
  changesPlan: boolean;
  inputs: CatalogInputV2[];
  needs: CatalogNeedV2[];
  delivers: 'pr' | 'document' | 'video' | 'report' | 'answer' | 'proposals' | 'none';
  /** What the run may change. */
  writes: 'nothing' | 'repo' | 'domain-artifacts' | 'documents' | 'proposals';
  /** Derived from the composed plan (each step's rubric, its pins and consent gates), the instruments and the
   *  proposal-only predicate. A saved shadow's own steps and instruments decide it. */
  gate: CatalogGateId[];
  requiresQe: boolean;
  seats: {
    distinctEvaluator: boolean;
    distinctJudge: boolean;
    excludeChangeAuthors: boolean;
    proposalOnly: boolean;
    notRunSeat: boolean;
    /** `false` in 1.0. */
    council: boolean;
  };
  /** garden archetype, for the eval labels. */
  archetype: string | null;
  typicalMinutes: [number, number] | null;
  cost: 'low' | 'medium' | 'high' | null;
  /** `unavailable`: this daemon cannot start it now (its engine does not serve the preset, or a saved shadow has fewer
   *  instruments than the built-in); `statusNote` says why. Never dropped from the wire. */
  status: 'available' | 'coming_soon' | 'unavailable';
  statusNote: string | null;
  release: CatalogRelease;
  /** `saved`: "Your version" (a saved shadow with at least the built-in's instruments). */
  source: 'builtin' | 'crew' | 'saved' | 'studio' | 'none';
  /** (DES-CATALOG-002 §4.6) A fingerprint of what this resolves to (the effective preset or style, its gate and its
   *  needs): a proposal freezes it, and Go refuses a changed one (`catalog_changed`). */
  resolution: string;
}

/** An old command that lands on one exact option: `/workflow-migration` → Migrate · In place. */
export interface CatalogAliasV2 {
  command: string;
  option: string | null;
}

export interface CatalogOptionV2 extends CatalogResolved {
  id: string;
  title: string;
  summary: string;
  words: string[];
  /** `/migrate upgrade`: the card's command and this option's word. */
  command: string | null;
  /** The option's word in the command grammar (`upgrade`), its own field, never the detection `words`. */
  optionWord: string | null;
}

/** One card. Its own resolution is its default option's, or its own launch. */
export interface CatalogCardV2 extends CatalogResolved {
  id: string;
  category: CatalogCategoryV2Id;
  title: string;
  summary: string;
  outcome: string;
  useWhen: string[];
  tags: string[];
  /** The words layer of detection and search. */
  words: string[];
  /** Investigate cards: quick · standard · deep (a brief line, never a plan change). */
  depth: boolean;
  variant: {
    axis: 'kind' | 'lens' | 'docStyle';
    label: string;
    default: string;
    options: CatalogOptionV2[];
  } | null;
  handoff: { card: string; option: string | null } | null;
  /** A coming card: what to do today. */
  nearest: { card: string; option: string | null } | null;
  later: { release: CatalogRelease; adds: CatalogInputKindV2; note: string }[];
  /** `/migrate`; `null` for a card without one (a hidden card, a deferred one). */
  command: string | null;
  aliases: CatalogAliasV2[];
  /** Not in the `/` list, the detection digest, a swap or a suggestion; reachable only by its alias. */
  hidden: boolean;
  usage: WorkflowCatalogUsage & { byOption: Record<string, number> };
}

/** `GET /workflows/catalog?v=2[&projectId=]`. */
export interface WorkflowCatalogV2Response {
  version: 2;
  /** Changes when any card, option, status or effective preset changes. A proposal freezes it. */
  rev: string;
  categories: { id: CatalogCategoryV2Id; title: string; summary: string }[];
  /** Coming and hidden cards included (each says so). A `yours` card has no command and no shape: launch it by its
   *  workflow (`POST /runs {workflow}`) as before; a shape names a seeded card only. */
  cards: CatalogCardV2[];
  /** `card` or `card:option` keys, at most 6, by this operator's launches. */
  top: string[];
  /** The input kinds this daemon's launch routes accept. */
  inputKinds: CatalogInputKindV2[];
  usage: WorkflowCatalogResponse['usage'];
}

// ── Detection (api-types 0.192.0, DES-CATALOG-002 §2.2; the detect route is advertised by `detectShape`) ─────────────

export interface ShapeGuess {
  card: string;
  option: string | null;
  depth: 'quick' | 'standard' | 'deep' | null;
  /** 0..1 */
  confidence: number;
  band: 'sure' | 'likely' | 'ask';
  /** One plain-text line (≤ 140 chars): the detector's words. */
  reason: string;
  /** `false` for a coming card: offer its `nearest` instead. */
  available: boolean;
  question: { text: string; choices: { label: string; card: string; option: string | null }[] } | null;
  source: 'words' | 'classify' | 'chat';
  catalogRev: string;
}

/** `POST /workflows/catalog/detect` body. */
export interface DetectShapeRequest {
  text: string;
  /** `false`: words only (the `/` list's instant row). */
  seat?: boolean;
  projectId?: string;
}

// ── The shape on every launch (api-types 0.192.0, DES-CATALOG-002 §4.4, `capabilities.launchShape`) ───────────────────

/**
 * What a launch was started as. Optional on `POST /runs`, `POST /projects/:id/demo` and
 * `POST /projects/:id/product/compose` (a chat's document proposal carries it on the proposal); send it only where `GET /health.capabilities.launchShape` is true (an older daemon's
 * strict schema refuses the field). Crew resolves it against the CURRENT catalog: a card or option that does not launch
 * what the route launches is **400** `shape_mismatch`; a catalog revision that changed since `catalogRev` is **409**
 * `catalog_changed`; a detected shape still at `band: 'ask'` is **409** `shape_ask`; a coming or unavailable card is
 * **409** `card_not_available`. A framing option's brief (and an Investigate card's depth line) is crew's, put first in
 * the run's brief. The run records it (`AgentSession.shape`), and usage counts by it.
 */
export interface LaunchShape {
  card: string;
  option: string | null;
  depth: 'quick' | 'standard' | 'deep' | null;
  by: 'person' | 'detected';
  catalogRev: string;
  guess?: { confidence: number; band: 'sure' | 'likely' | 'ask'; source: 'words' | 'classify' | 'chat'; reason: string; detectionRunId: string | null };
}

/**
 * What a run was launched with, recorded on its `run.launched` entry (DES-CATALOG-002 §2.5): a reshape launches the
 * replacement from it. Absent fields were not sent.
 */
export interface LaunchEnvelope {
  words: string;
  repoRef?: string;
  projectId?: string;
  clisJson?: string;
  primary?: string;
  humanConfirm?: string;
  deliver: 'pr' | 'none';
  deliverGate?: 'human' | 'auto';
  chatId?: string;
  skipQeAcceptance?: { reason: string };
  forceQeAcceptance?: true;
  reducedAssurance?: true;
  power?: boolean;
  revisesPr?: number;
  campaignId?: string;
  groupLabel?: string;
  baseRef?: string;
  shape?: LaunchShape;
  /** The chat proposal (pid) whose Go launched it. */
  fromProposal?: string;
}

/**
 * `POST /runs/:id/reshape` body (`capabilities.reshapeRun`): start a run held at its FIRST work-plan approval again as
 * another card or option. Crew writes the crew-made proposal `<chatId>:reshape:<runId>:<requestId>` and runs its Go
 * under the chat's lock: the replacement is validated, the held plan gate is answered Reject (`reshaped`), and the
 * replacement launches from the held run's launch envelope (`retryOf` the held run, `shape.by: 'person'`, its plan
 * held). A repeated `requestId` is idempotent. **409** `reshape_after_work` once a work plan was accepted (use the
 * plan's own edit) or when the run ended before its plan was answered; **409** `reshape_not_chat` for a run not
 * launched from a chat proposal; **409** `proposal_blocked` when the new card needs an input the run lacks (send it in
 * `inputs`); **409** `reshape_loses_check` (see `confirmLoss`); **400** `edits_invalid` for a card or option that does
 * not exist. A launch refused after the Reject is **502** `launch_failed` with the refusal's words: the reshape proposal
 * stays accepting, and the same request, or Go on the reshape (or on its corrected descendant), tries again: Go on a
 * reshape that has not answered the held plan yet answers it first, as this route does.
 */
export interface ReshapeRunShape {
  card: string;
  option?: string | null;
  depth?: 'quick' | 'standard' | 'deep' | null;
  inputs?: Record<string, ProposalInputValue>;
  requestId: string;
  /** The person's press on the reshape question naming what the new shape gives up: the ids it was shown (the 409's
   *  `lost` and `lostSeats`). Without them, a replacement with fewer checks or seat rules than the held job is **409**
   *  `reshape_loses_check` with `lost` (check ids) and `lostSeats` (seat rules), and nothing is answered; a loss beyond
   *  the ids sent is refused the same way. */
  confirmLoss?: string[];
}

/**
 * {@link ReshapeRunShape}, with (api-types 0.194.0) the plan version the person was offered it on: a `plan_offer`'s `ord`
 * and `planRev`, BOTH or neither (one alone is **400**). When sent, a held plan revised since is **409** `gate_changed`
 * and nothing is answered.
 */
export type ReshapeRunBody = ReshapeRunShape & ({ ord: number; planRev: number } | { ord?: never; planRev?: never });

export interface ReshapeRunResponse {
  view: ChatProposalView;
}

// ── Projects (DES-PROJECT-001) — the experience-plane keystone ─────────────────

/** Project lifecycle: `active ⇄ archived`, no hard delete (ADR §1.3). */
export type ProjectLifecycle = 'active' | 'archived';

/**
 * A named, control-plane-owned container whose members are work units from any
 * plane (`GET /projects`, `GET /projects/:id`). Mirrors wicked-core's serde
 * shape (`project.rs`) — Rust `Option` fields arrive as `null`, never absent.
 * The synthesized `default` project ("Unfiled") appears in lists with
 * `id: "default"`, `scope: ""`, and zero timestamps; it rejects PATCH/attach.
 */
export interface Project {
  /** `proj_<sortable>` — minted by control at create; or the reserved `default`. */
  id: string;
  name: string;
  description: string | null;
  status: ProjectLifecycle;
  /** The estate scope path of this project's record (`project:<id>`; `""` for `default`). */
  scope: string;
  /** Unix millis. */
  created_at: number;
  /** Unix millis. */
  updated_at: number;
  /**
   * DES-MERGE-001 §7.1 — the wicked-interactive docs root this project speaks to; `null` ⇒
   * the shared default root (ADR-0025). Held crew-side and merged onto the engine's row at the
   * route boundary, so the wire carries ONE project shape. Always present on a read.
   */
  interactiveRoot?: string | null;
  /**
   * (crew#552) This project's override of the `onboardingAutoCapture` setting — whether a completed
   * onboarding of a repo filed here chains `capture-learnings`. `null` ⇒ the daemon setting applies.
   * Held crew-side like {@link interactiveRoot}; always present on a read.
   */
  autoCapture?: boolean | null;
  [k: string]: unknown;
}

/**
 * A typed, opaque membership reference (ADR §1.2). `member_kind` is the open
 * `<product>.<noun>` grammar (`crew.run`, `crew.chat`, `crew.repo`,
 * `crew.workflow`, `interactive.doc`, reserved `studio.session`).
 */
export interface ProjectMember {
  /** Derived from `(project_id, member_kind, member_ref)` — the UNIQUE constraint. */
  id: string;
  project_id: string;
  member_kind: string;
  /** Opaque to the engine; `crew.*` refs are checked at the API layer at attach time. */
  member_ref: string;
  /** Skin hints (doc root, display title, …) as JSON text; `null` when none. */
  meta: string | null;
  /** Unix millis. */
  attached_at: number;
  /** The attaching surface: `studio` | `interactive` | `cli` | `api`. */
  attached_by: string;
  [k: string]: unknown;
}

/** `GET /projects/:id` — detail + members (ADR §5.2). */
export interface ProjectDetail {
  project: Project;
  members: ProjectMember[];
}

/** `POST /projects` body. */
export interface CreateProjectBody {
  /** 1–120 chars; unique among ACTIVE projects (409 on collision). */
  name: string;
  description?: string;
}

/** `PATCH /projects/:id` body — rename / describe / archive / restore. */
export interface UpdateProjectBody {
  name?: string;
  /** `""` clears the description. */
  description?: string;
  status?: ProjectLifecycle;
  /** DES-MERGE-001 §7.1 — bind this project to a wicked-interactive docs root.
   *  `null` clears the binding back to the shared default root. */
  interactiveRoot?: string | null;
  /** (crew#552) Override `onboardingAutoCapture` for this project; `null` clears it back to the setting. */
  autoCapture?: boolean | null;
}

/** `POST /projects/:id/members` body. */
export interface AttachMemberBody {
  /** `<product>.<noun>` (open grammar). */
  kind: string;
  ref: string;
  /** Skin hints, carried opaquely. */
  meta?: Record<string, unknown>;
  /** The attaching surface; defaults to `api`. */
  attachedBy?: 'studio' | 'interactive' | 'cli' | 'api';
}

/**
 * The crew half of a governed doc delete (crew#338) — what
 * `DELETE /projects/:projectId/interactive/docs/:doc` did to crew's four handoff ledgers
 * (`interactive-{draft,edit,chat,demo}-ledger.json`). Present on every answer of that route so
 * a partial result can never hide.
 */
export interface InteractiveDocDeleteLedgerReport {
  /** True iff every ledger was swept without error. On the 502 refusal paths this is false with
   *  `skipped: true` — the sweep deliberately did not run because interactive's half did not
   *  happen (nothing diverged). */
  ok: boolean;
  /** Every replay-dedup row key actually dropped (`<doc>`, `<doc>:v<n>`, `<doc>:m:<id>`, …).
   *  Empty ⇒ nothing was there — deleting a never-drafted doc is a clean no-op on this side. */
  removed_keys: string[];
  /** The ledgers that could NOT be swept, by seam name (`draft`|`edit`|`chat`|`demo`) and cause.
   *  Present only when `ok` is false and the sweep actually ran. */
  errors?: { ledger: string; error: string }[];
  /** True ⇒ the sweep was deliberately skipped (interactive refused/failed the retire, so
   *  crew's rows are still doing their job and nothing diverged). */
  skipped?: boolean;
}

/**
 * `DELETE /projects/:projectId/interactive/docs/:doc` (crew#338) — 200: the bridge's own retire
 * answer (interactive#189's wire, relayed verbatim) plus crew's ledger report. The route's
 * non-200 answers carry `error` plus the same `ledger` report (404 unknown doc — the ledger is
 * STILL swept, cleaning ghosts of hand-deleted workspaces, but ONLY on the retire wire's own
 * 404 body `{"error":"unknown doc"}`; 500 partial — interactive retired but the sweep failed,
 * the body names both halves; 502 — interactive did not retire (5xx, unreachable, or a 404
 * without the wire's body from a bridge predating the retire route), nothing swept; 409 — the
 * bridge's build-in-flight refusal relayed verbatim, no `ledger` field).
 */
export interface InteractiveDocDeleteResponse {
  /** The doc name (slug). */
  name: string;
  kind: 'doc' | 'html' | 'source' | 'demo';
  retired: true;
  /** True on a repeat delete — idempotent, with the ORIGINAL `retired_at` and no `event_id`. */
  already_retired: boolean;
  /** ISO-8601 retirement timestamp. */
  retired_at: string;
  /** Head version at retirement. */
  head: number;
  /** Lineage size at retirement. */
  versions: number;
  /** The `wicked.interactive.doc.retired` bus event id — first retire only (no re-emit). */
  event_id?: number;
  /** What crew dropped from its handoff ledgers. */
  ledger: InteractiveDocDeleteLedgerReport;
}

/** One hand-pinned demo step on a `kind: "demo"` create (api-types 0.30.0): the wizard's ordered
 *  steps the governed run authors the spec from (ADR-0018: the agent authors, the service records). */
export interface InteractiveDemoStepDraft {
  index: number;
  subject: string;
  action: string;
}

/**
 * The body of `POST /projects/:projectId/interactive/api/docs` as crew's proxy understands it
 * (acceptance finding F-046; api-types 0.30.0 — the studio types its create from THIS declaration,
 * no local mirror). The bridge's own fields (`name`, `kind`, `html`, `brief`, `source_paths`,
 * `url`, `demo_steps`, `style`, `project`, `source_message_id`) are relayed as-is — this type
 * documents the two things CREW adds at the proxy before forwarding:
 *
 *  - `repo_ref` / `repo_refs` — the repository (or repositories) this document is ABOUT, each a
 *    registered repo id, its registry name, or its root directory's basename. Crew validates them
 *    against the project's `crew.repo` members BEFORE the bridge sees the request (a miss is the
 *    400 {@link InteractiveDocCreateRefusal}, nothing created), strips them from the forwarded
 *    body, and remembers the binding so the governed draft/demo run is grounded on THOSE repos
 *    (offline snapshot + the project graph) — never on the project's first member. Unfiled
 *    (`default` mount) documents cannot name a repository.
 *  - `style` — passed through when given; when ABSENT crew infers it from the brief's format
 *    words (print-ready / A4 / brochure → `brochure`; slides / deck → `ppt`; memo / whitepaper →
 *    `doc`) so the bridge's own print instructions apply to a print brief. No format words → the
 *    bridge's `web` default.
 */
export interface InteractiveDocCreateRequest {
  /** The doc name; the bridge slugifies it (409 when taken or retired). */
  name?: string;
  /**
   * (api-types 0.171.0, DES-CHAT-ARTIFACTS-001 §5.2) The chat a proposal's create comes from. Accepted ONLY with
   * `proposal_id`, and only when that chat holds a `proposal_accepting` record of the caller's whose identity names
   * this document in this mount and whose stored resolution lists every `repo_ref(s)`: then an Unfiled document may
   * name those repositories (`unfiled_doc_repo` is lifted through the record, nothing else). Anything else is a 400
   * `proposal_grant_refused` and nothing is created. Crew sends these itself on a proposal's Go.
   */
  chat_id?: string;
  /** (api-types 0.171.0) The proposal (`<chatId>:<turnId>` or `<chatId>:retry:<runId>`); see `chat_id`. */
  proposal_id?: string;
  /** Omitted = a plain html doc (`html` required); `source` = generated from brief/sources; `demo` = a recording. */
  kind?: 'source' | 'demo';
  /** A plain html doc's content (or a `source` doc's seed). */
  html?: string;
  brief?: string;
  source_paths?: string[];
  /** `kind: "demo"` — the live app URL to record against. */
  url?: string;
  /** `kind: "demo"` — hand-pinned steps; omitted = the run authors them from the brief. */
  demo_steps?: InteractiveDemoStepDraft[];
  style?: 'web' | 'ppt' | 'brochure' | 'doc';
  /** Crew project binding (DES-PROJECT-001 §2.3): registration is the authority. */
  project?: string;
  /** The thread message this generation came from (§7.6). */
  source_message_id?: string;
  /** ONE subject repository: a repo id, its name, or its root basename. */
  repo_ref?: string;
  /** SEVERAL subject repositories (at most 8); the union with `repo_ref`, de-duplicated. */
  repo_refs?: string[];
  /**
   * Per-doc council roster override (crew#631; crew ≥ 0.7.40 — check `GET /health` capabilities
   * `seatChipOnCreate` before sending). JSON-serialised `AgenticCli[]`; defaults to the daemon's
   * full roster when absent. Seat keys not present in `GET /roster` → 400.
   */
  clisJson?: string;
  /** Launch channel (crew#632). Persisted to the run's `run.launched` audit entry and served on
   *  run DTOs as `channel`. ABSENT when the caller does not know the channel. */
  channel?: 'studio' | 'cli' | 'api';
  /** Launch actor (crew#632). Free-form string (≤ 256 chars) identifying the human or service
   *  that triggered the launch. ABSENT when unknown. */
  actor?: string;
}

/**
 * The bridge's answer to a successful `POST /projects/:projectId/interactive/api/docs`, relayed
 * verbatim by crew's proxy (api-types 0.30.0): interactive's `{ name, head, … }` — `generating`
 * for a `kind: "source"` doc whose first draft a governed run now produces, `learning` for a demo,
 * `project_id` echoed for a project-bound doc.
 */
export interface InteractiveDocCreateResult {
  name: string;
  head: number;
  kind?: 'doc' | 'demo';
  generating?: boolean;
  learning?: boolean;
  project_id?: string;
}

/**
 * Crew's 400 on `POST /projects/:projectId/interactive/api/docs` when the request names a
 * repository the document cannot be grounded on (F-046; api-types 0.30.0). Nothing was created
 * on the bridge.
 */
export interface InteractiveDocCreateRefusal {
  /** Human-readable, names the fix (attach the repo, pick one of `available`, name it by id, …). */
  error: string;
  /**
   * `repo_not_in_project` — a ref matched no member repo; `unfiled_doc_repo` — a repo named on the
   * Unfiled mount; `invalid_repo_ref` — junk spelling / shape / over the cap; `ambiguous_repo_ref`
   * — a name or basename shared by several member repos (name it by id); `project_mismatch` — the
   * body's `project` is not the route's project (or is present on the Unfiled mount). The proxy
   * canonicalizes an OMITTED `project` from the route. `proposal_grant_refused` (api-types 0.171.0) — `chat_id`
   * without `proposal_id` (or the reverse), or no `proposal_accepting` record of the caller's in that chat that names
   * this document, this mount and every requested repository.
   */
  code: 'repo_not_in_project' | 'unfiled_doc_repo' | 'invalid_repo_ref' | 'ambiguous_repo_ref' | 'project_mismatch' | 'proposal_grant_refused';
  /** The refs the request named, as spelled (best-effort stringified when malformed). */
  requested: string[];
  /** The subset of `requested` that matched no member repo (`repo_not_in_project` only). */
  missing?: string[];
  /** `ambiguous_repo_ref`: each ambiguous ref with the member repos it names. */
  ambiguous?: Array<{ ref: string; candidates: Array<{ id: string; name: string }> }>;
  /** The project's `crew.repo` members the request could have named. */
  available?: Array<{ id: string; name: string }>;
}

/**
 * The 502 the create earns when the bridge dropped the connection AFTER the request had reached it
 * (api-types 0.30.0): the document may already exist, so the proxy never replays the POST — list the
 * project's documents before creating again.
 */
export interface InteractiveDocCreateUndetermined {
  code: 'create_undetermined';
  error: string;
}

/**
 * The payload of `wicked.interactive.status.posted` as crew's own seams emit it (`producer_id:
 * "wi-crew"`, relayed on `/ws` inside an `interactiveEvent` frame; api-types 0.30.0). Acceptance finding F-045: every
 * seam emit — status narration, the terminal error/complete lines, and the closing
 * `draft.completed` / `edit.completed` / `demo.requested` — now carries `project_id` for a
 * project-bound document (omitted for an Unfiled one), exactly like the bridge's own emits, so a
 * skin can file the frame under the right thread. A skin should ALSO match frames by
 * `document_id` alone when the doc is open under exactly one mount (belt and braces).
 */
export interface InteractiveStatusPosted {
  ts: string;
  document_id: string;
  /** Present for a project-bound document. */
  project_id?: string;
  state: 'processing' | 'working' | 'asking' | 'complete' | 'error';
  message?: string;
  /** The edit seam stamps the handoff version it is answering. */
  version?: number;
  /** Wave 6 (F-4R2-005 root fix; api-types 0.36.0): the governed run this narration is about, so a
   *  skin keys the thread per run. Absent on a pre-launch status and on a pre-0.36 daemon. */
  run_id?: string;
  /** Wave 6: the unit (ord) the line narrates — the latest unit-scoped engine frame's `ord`, so a
   *  skin renders one council at a time. Absent before the first unit-scoped frame. */
  unit_ord?: number;
  /**
   * crew#512 (api-types 0.93.0): the document's repository grounding as data — present on exactly
   * ONE frame per draft launch, the same `working` frame whose `message` is the "Grounded on …" /
   * "Requested repository … skipped." narration (the text stays, for a skin that renders the
   * transcript only). A skin keys a persistent header chip off this and never parses the sentence.
   * Absent on every other frame, on a pre-0.93 daemon, and when the project has no repositories.
   */
  grounding?: InteractiveDocGrounding;
}

/**
 * Where a document is grounded and why (crew#512; api-types 0.93.0) — the structured twin of the
 * draft seam's "Grounded on …" narration (`groundingNarration`, doc-grounding.ts). Rides the one
 * `InteractiveStatusPosted` frame that carries the narration and, once recorded, the document's
 * `InteractiveDocSummary` row — the same object in both places, from the `crew-grounding.json`
 * sidecar beside the document.
 */
export interface InteractiveDocGrounding {
  /** Registry ids of the repositories the launch grounded on — the worker reads an offline snapshot
   *  of each. `[]` = not repository-grounded (brief + code graph only). Names resolve through `GET /repos`. */
  repo_refs: string[];
  /** Why those: `named` — `repo_ref(s)` on the create request; `brief` — the brief names member repos;
   *  `sole-member` — the project's only repository; `none` — nothing named, nothing inferred. */
  source: 'named' | 'brief' | 'sole-member' | 'none';
  /** Requested repositories that grounded nothing, with why (the narration's "skipped" clauses). */
  skipped: InteractiveDocGroundingSkip[];
  /** How many repositories the project has — the "1 of N" in a chip; `0` for a repo-less project. */
  member_count: number;
}

/** One repository a launch did not ground on, as spelled on the request (or its registry id). */
export interface InteractiveDocGroundingSkip {
  ref: string;
  /** `not-a-member` — not (or no longer) a project member; `ambiguous` — several members share that
   *  name, the registry id disambiguates; `unsnapshotable` — a member whose offline snapshot failed
   *  (too large, unreadable, …), so the task names it but the worker has no copy. */
  reason: 'not-a-member' | 'ambiguous' | 'unsnapshotable';
}

// ── EP-C2: a document's checks — the four reviewers (api-types 0.88.0) ─────────────────────────

/** The four reviewers, by `wicked.interactive.review.requested`'s schema id (Intent = `match`, Quality = `qe`). */
export type DocReviewerId = 'match' | 'a11y' | 'copy' | 'qe';

/** Where a document check came from, in the checks panel's words. */
export type DocCheckSource = 'review:intent' | 'review:a11y' | 'review:copy' | 'review:quality';

/** One thing a reviewer found. A finding never edits the document; fixing it is the operator's choice. */
export interface DocCheckFinding {
  /** The `data-wid` the finding is about; `null` = unanchored (the host says so, and checks the anchor against its own inventory). */
  wid: string | null;
  severity: 'low' | 'medium' | 'high';
  sentence: string;
}

/**
 * One reviewer's verdict on one saved version of a document — a wicked-ledger verdict row, stamped
 * with the crew run that produced it (`run_id`). There is no second verdict store.
 */
export interface DocCheck {
  /** The ledger verdict row's id. */
  id: string;
  source: DocCheckSource;
  reviewer: DocReviewerId;
  /** The version that was reviewed. A check on an older version than the one asked for is shown "on version N". */
  version: number;
  /** `pass` (nothing needs changing) · `fail` (changes asked for) · `inconclusive` (the reviewer could not run). */
  state: 'pass' | 'fail' | 'inconclusive';
  /** One plain sentence: why this state. */
  sentence: string;
  findings: DocCheckFinding[];
  /**
   * Who reviewed. `evaluator` is true only when the document's authoring runs are on record AND the
   * reviewing seat is not one of their seats — shown, never inferred. `author_known: false` (a version
   * the operator typed, or runs no longer on record) means no seat could be excluded, and says so.
   */
  by: { seat: string | null; evaluator: boolean; excluded_seats: string[]; author_known: boolean };
  /** The skill the reviewer loaded; `null` when it worked from the built-in rubric (the skill is not installed). */
  skill: string | null;
  run_id: string;
  /** ISO-8601: when the verdict was recorded. */
  at: string;
}

/**
 * `GET /projects/:projectId/interactive/docs/:doc/checks?version=` → 200. Per reviewer, the newest
 * verdict at or below `version` (every version when omitted) — so a newer review replaces an older
 * one, and an older one stays visible until then. `checks: []` = never reviewed.
 */
export interface DocChecksResponse {
  document_id: string;
  /** The `version` asked for; `null` when the query named none. */
  version: number | null;
  checks: DocCheck[];
  /**
   * (api-types 0.197.0, DES-CHAT-ARTIFACTS-001 §11.2) What the writer could not confirm, listed BESIDE the document,
   * never inside it: the notes of the asked version (the head when none was asked) or, for a version a person made by
   * hand, of its nearest ancestor whose run recorded notes (`from_version` says which; show it labelled "from vN").
   * `null` = no run on its lineage recorded notes ("No notes were recorded": a version from before notes were
   * required, or one whose run's record expired: crew keeps the newest 500 per document). Absent on an older daemon.
   */
  notes?: DocNotes | null;
  /**
   * (api-types 0.197.0, PLAN G12) The floor crew measured on the file the asked version's run announced, right before
   * it landed (interactive then adds its anchors and the document's theme): a HOST measurement (draw it "measured by the
   * host"), never a review. `null` = not measured (a version a person made by hand, one from before this record, or one
   * whose record expired: crew keeps the newest 500 per document). Absent on an older daemon.
   */
  floor?: DocFloorCheck | null;
}

/** (api-types 0.197.0) The writer's notes of one run (`notes.json`), as crew validated and stored them at landing. */
export interface DocNotes {
  /** The version these notes belong to: the asked version, or its nearest ancestor whose run recorded notes. */
  from_version: number;
  run_id: string;
  /** Claims the writer left out because nothing confirmed them, each with why. */
  left_out: Array<{ claim: string; why: string }>;
  /** The source tokens the writer was given, and whether it used each. */
  sources: Array<{ token: string; used: boolean }>;
  assumptions: string[];
  /** Sources CREW struck before that run (not authorized, gone, too large), with the reason: crew's own record, not the
   *  writer's. */
  struck: Array<{ token: string; reason: string }>;
}

/** (api-types 0.197.0) The document floor crew re-derived on a version's file before it landed (PLAN G12). */
export interface DocFloorCheck {
  /** Always `floor`: measured by the host, not a reviewer's verdict. */
  source: 'floor';
  version: number;
  run_id: string;
  /** `pass` every rule met; `unverified` no rule failed but something could not be measured (said in `summary`);
   *  `unavailable` the floor could not run on this host. A failing floor lands nothing, so it is never recorded here. */
  verdict: 'pass' | 'unverified' | 'unavailable';
  /** The page count: `measured` = a renderer printed it (else a structural lower bound). `null` = no page budget. */
  pages: { count: number; measured: boolean; budget: number | null; exact: boolean } | null;
  /** One plain sentence. */
  summary: string;
  /** sha256 of the exact file the floor judged (as the run announced it, before interactive anchored and themed it). */
  sha256: string;
  /** ISO-8601. */
  at: string;
}

/**
 * One row of `GET /projects/:projectId/interactive/api/docs` (crew#472) — the bridge's own
 * `GET /api/docs` row (interactive's `listDocs` shape, relayed field-for-field) stamped with the
 * project whose mount it was listed under. Docs roots are partitioned per project (the `default`
 * project keeps the legacy shared root), so `projectId` is the attribution a client rendering
 * docs from several projects at once cannot otherwise recover.
 */
export interface InteractiveDocSummary {
  /** The doc name (slug). */
  name: string;
  /** Manifest `kind`; a manifest without one lists as `doc`. */
  kind: 'doc' | 'html' | 'source' | 'demo';
  /** Manifest `style` (the bridge's set: `web` | `ppt` | `brochure` | `doc`); ABSENT when the
   *  manifest carries none (the bridge renders that as `web`). */
  style?: 'web' | 'ppt' | 'brochure' | 'doc' | (string & {});
  /** Head version. */
  head: number;
  /** Lineage size. */
  versions: number;
  /** ISO-8601 timestamp of the head version, or null when the lineage is empty. */
  updated_at: string | null;
  /** Present only on a retired (tombstoned) row, which lists only with `?includeRetired=1`. */
  retired?: true;
  /** ISO-8601 retirement timestamp; present with `retired`. */
  retired_at?: string;
  /** The crew project this row was listed under — the mount's `:projectId`. */
  projectId: string;
  /**
   * crew#512 (api-types 0.93.0): the repository grounding the draft seam resolved for this document,
   * read from the `crew-grounding.json` sidecar beside it — the same object the launch's status
   * frame carried, so a reopened document shows its chip without replaying the thread. Absent
   * until a draft launch resolved it (a document still generating, one created before this release, an
   * unfiled document) and on a pre-0.93 daemon.
   */
  grounding?: InteractiveDocGrounding;
}

/**
 * `GET /api/v1/interactive/docs` (api-types 0.36.0, studio #263) — every interactive document across
 * projects, listed by the DAEMON from disk WITHOUT spawning a bridge: each project's docs root
 * (the per-project `interactiveRoot` binding, else `WICKED_INTERACTIVE_ROOT`, else the default
 * root / its `projects/<id>` partition), each slug-named child carrying a `versions.json`, read by
 * the bridge's own `listDocs` rules — plus what only the daemon knows: the seams that answered
 * the document and the governed runs they launched (the handoff ledgers). The per-project
 * `GET /projects/:id/interactive/api/docs` spawns one bridge per project (≈60 s cold start) — a
 * skin must never fan that out on mount; this is the listing it mounts with. `?includeRetired=1`
 * lists tombstoned rows too.
 */
export interface InteractiveDocsListing {
  /** Newest first (by `updatedAt`), then by name. */
  docs: InteractiveDocIndexRow[];
  /** Project docs roots the daemon could not read (or a partition its containment walk refused),
   *  with the reason — never silently dropped. `[]` when every root was readable. */
  unreachable: InteractiveDocsUnreachable[];
}

/** The seams that can answer a document (the handoff ledgers). `theme` (EP-C4 theme learning) and
 *  `review` (EP-C2 reviews) keep their rows in the edit seam's ledger and are told apart by the row
 *  key (api-types 0.90.0, crew#785): a document only reviewed reads `review`, never `edit`. */
export type InteractiveSeamKind = 'draft' | 'edit' | 'chat' | 'demo' | 'theme' | 'review' | (string & {});

/** One document on the daemon-wide listing (api-types 0.36.0). */
export interface InteractiveDocIndexRow {
  /** The project whose docs root holds the document. A root SHARED by several projects (an
   *  explicit `interactiveRoot` binding, or `WICKED_INTERACTIVE_ROOT` applying to all) lists once,
   *  under the first project in listing order (the synthesized `default` first). */
  projectId: string;
  /** The doc name (slug). */
  name: string;
  /** Manifest `kind`; a manifest without one lists as `doc`. */
  kind: 'doc' | 'html' | 'source' | 'demo' | (string & {});
  /** Head version; `null` when the manifest carries none. */
  head: number | null;
  /** Lineage size. */
  versions: number;
  /** ISO-8601 of the head (last) version, or `null` when the lineage is empty. */
  updatedAt: string | null;
  /** Present only on a retired (tombstoned) row, listed only with `?includeRetired=1`. */
  retired?: true;
  /** ISO-8601 retirement timestamp; present with `retired`. */
  retiredAt?: string;
  /** The seams that answered this document, from the handoff ledgers (`[]` = none yet). */
  kinds: InteractiveSeamKind[];
  /** The governed runs those seams launched for it (ledger order) — the doc ↔ run binding. */
  runs: string[];
  /** (crew#896) Manifest `style`, as the per-project list relays it; ABSENT when the manifest
   *  carries none. */
  style?: 'web' | 'ppt' | 'brochure' | 'doc' | (string & {});
  /**
   * (crew#896) The repository grounding the draft seam resolved for this document, read from the
   * same `crew-grounding.json` sidecar the per-project list reads (see
   * {@link InteractiveDocSummary.grounding}). ABSENT until a draft launch resolved it, and on a
   * daemon before api-types 0.100.1.
   */
  grounding?: InteractiveDocGrounding;
}

/** A project docs root the listing could not read (api-types 0.36.0). */
export interface InteractiveDocsUnreachable {
  projectId: string;
  /** The resolved root, or `null` when the containment walk refused the partition before resolving one. */
  root: string | null;
  error: string;
}

/**
 * One normalized entry of the merged project activity feed
 * (`GET /projects/:id/activity`, ADR §5.2): core events of member runs/chats
 * ∪ bus `wicked.interactive.*` events carrying this `project_id`.
 */
export interface ActivityEntry {
  /** Stable entry id (`crew:<run>:<seq>` | `bus:<event_id>`) — the cursor tiebreaker. */
  id: string;
  /** Unix millis. */
  ts: number;
  source: 'crew' | 'interactive';
  /** The event type (`awaitingHuman`, `wicked.interactive.version.created`, …). */
  kind: string;
  /** The member the entry belongs to (run id, doc name). */
  ref: string;
  summary: string;
  /** The original frame/payload, verbatim. */
  raw: unknown;
}

/** `GET /projects/:id/activity` — newest-first, cursor-paginated on `(ts, id)`. */
export interface ActivityPage {
  projectId: string;
  entries: ActivityEntry[];
  /** Opaque; pass back as `?cursor=`. `null` ⇒ no older entries. */
  nextCursor: string | null;
}

/**
 * A durable interaction request (DES-PROJECT-001 §5.3) as the engine persists
 * it — written in the same transaction as the run's `awaiting_human`
 * transition, resolved in the same transaction as the gate decision. The
 * prompt inbox (`GET /projects/:id/prompts`) returns the OPEN ones across the
 * project's member runs.
 */
export interface InteractionRequest {
  /** `ir_<derived>` — stable across re-pauses of the same `(run, kind, ord)`. */
  id: string;
  /** The owning run. */
  session_id: string;
  kind: 'gate' | 'elicitation';
  /** The unit ordinal the gate pauses before; `null` when not unit-bound. */
  ord: number | null;
  /** The already-run unit the gate reviews, when attributable. */
  reviewing_ord: number | null;
  prompt: string;
  /** (api-types 0.124.0 types the engine field) WHY the run paused — mirrors
   *  `awaitingHuman.gateKind`. `null`/ABSENT on a row written before the field. */
  gate_kind?: string | null;
  status: 'open' | 'answered' | 'expired' | 'cancelled';
  /**
   * The decision payload (JSON text, e.g. `{"approve":true,"amend":null}`) once resolved. Its
   * `action` names the arm; `"floor_fix"` (crew#891, wicked-core#782) replaces `"approve"` when an
   * approve with a note at a read-only phase's floor gate was taken as a floor fix — it IS an
   * approve.
   */
  answer: string | null;
  /** Unix millis. */
  created_at: number;
  /** Unix millis; `null` while open. */
  resolved_at: number | null;
  [k: string]: unknown;
}

/** `GET /projects/:id/prompts` — the open prompt inbox across member runs. */
export interface ProjectPrompts {
  projectId: string;
  prompts: InteractionRequest[];
}

/**
 * `POST /chats` body (gains `projectId` with DES-PROJECT-001; `repoRefs` and the SCOPE semantics
 * with crew#502).
 *
 * A chat is SCOPED (crew#502, F-067): its seats run in a private scratch root — never a repo and
 * never the daemon's working directory — with the scoped repositories as read roots and, where a
 * graph can be bound, a READ-ONLY wicked-estate MCP over it (the grounding governed runs get). The
 * scope is: the explicit `repoRefs` (plus the legacy single `repoRef`, merged in) when given, else
 * ALL of `projectId`'s registered `crew.repo` members, else nothing (the seats see only their
 * scratch root). The resolved scope comes back as {@link ChatOpenResponse.scope}.
 */
export interface ChatOpenBody {
  chatId?: string;
  clis?: string[];
  /** One repo in scope — the legacy spelling; merged into `repoRefs`. */
  repoRef?: string;
  /** The repos in scope, by registry id or name (1–32). With `projectId` the PROJECT graph grounds
   *  them; without it a single repo's own graph does, and several repos get no graph. */
  repoRefs?: string[];
  /** File the chat into a project (`crew.chat` membership, attached on open) — and, when no
   *  `repoRefs` are given, scope it to every registered `crew.repo` member of that project. */
  projectId?: string;
  /**
   * The scope the caller NAMES (api-types 0.39.0, studio#323 R4). Omitted ⇒ the legacy inference
   * above (`repoRefs` ⇒ `repos`, else `projectId` ⇒ `project`, else `none`) — unchanged for older
   * skins. Named, the daemon resolves exactly that kind or refuses with 400:
   *   - `system`     — the platform itself (daemon, seats, runs, config): NO repository and no code
   *                    graph. The seats have no live read of the daemon; what they know of it is what
   *                    the message carries. Takes no `repoRefs`; `projectId` only files the chat.
   *   - `everything` — EVERY repository registered with the daemon, across all projects, as read
   *                    roots — never an enumerated list (no 1–32 cap). No single code graph spans
   *                    them, so none is bound. Takes no `repoRefs`; `projectId` only files the chat.
   *   - `project`    — requires `projectId`; takes no `repoRefs` (name `repo` to narrow).
   *   - `repo`       — requires `repoRefs`; `repos` is the same kind in its legacy spelling.
   *   - `none`       — the legacy unscoped chat; takes neither `projectId` nor `repoRefs`.
   */
  scopeKind?: ChatScopeRequestKind;
  /**
   * (DES-ASK-TEAM-CHAT-001 §4.1; api-types 0.92.0) The seat the operator CHOSE as the primary
   * agent — one of the eligible seats, else 400. Omitted: the engine picks one at random
   * (`path.started.selection: "random"`).
   */
  primary?: string;
  /** (api-types 0.137.0, DES-SYSTEM-CHAT) The page the chat was started on, for the history list. */
  startedOn?: ChatStartedOn;
  /**
   * (api-types 0.141.0, crew#1157) Run every turn of this chat as a READ-ONLY workflow: `analyze`
   * answers questions about the repositories in scope from the code graph and the files, each claim
   * cited, changing nothing. The chat seats ONE helper (`primary`, else the first eligible), asks for
   * no reviewer, never delivers, and its seats propose no work. A name chats do not run is a 400; an
   * engine without it is a 409. Send it only when `GET /health.capabilities.chatWorkflows` names it.
   */
  workflow?: string;
  /**
   * (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §6.3) "Ask about this" on a document no open chat holds: the
   * artifact ref (`<mount>/<doc>`). Allowed for a chat with no `projectId`, or for a project chat whose project is the
   * document's mount (checked before anything is read; else 400 `seed_out_of_scope`). Crew then checks the document
   * exists (404 `seed_not_found`) and, for a project chat, that every repository it was made about belongs to the
   * project (else 400 `seed_out_of_scope`). When the request names no `repoRefs` and its `scopeKind` is not
   * `everything` or `project`, the chat reads the repositories the document was made about (its recorded binding);
   * a `system` or `none` kind then becomes the repository scope. A document made about no repository seeds nothing.
   * A non-person actor is refused (403 `seed_refused`). Send only when
   * `GET /health.capabilities.chatArtifacts.context === true`.
   */
  seedFromArtifact?: string;
  /**
   * (api-types 0.192.0, DES-CATALOG-002 §4.6) A `/` pick or a command with no chat open: the chat opens with this
   * person-made proposal in it. Needs `requestId`: the chat id and the proposal id derive from (the person, it), so a
   * retry after a lost response returns the same chat and proposal (completing the proposal if it was missing); a
   * `chatId` beside it is a 400. A person only (403 `proposal_refused`, before the chat is created or a seat warmed).
   * Send only where `chatJobProposals` is true.
   */
  seed?: ChatSeed;
  requestId?: string;
  /** (api-types 0.192.0) As {@link ChatMessageBody.accepts}. */
  accepts?: Array<'job' | 'onboard' | 'cut'>;
}

/** The scope a `POST /chats` caller may name (api-types 0.39.0, studio#323 R4). */
export type ChatScopeRequestKind = 'system' | 'everything' | 'project' | 'repo' | 'repos' | 'none';

/**
 * How a chat's scope was chosen (crew#502). `system` and `everything` (api-types 0.39.0,
 * studio#323 R4) come back only for a request that named them (`ChatOpenBody.scopeKind`); a named
 * `repo` comes back as `repos`, the kind for an explicit repo list.
 */
export type ChatScopeKind = 'system' | 'everything' | 'project' | 'repos' | 'none';

/** One repository a chat's seats may read. */
export interface ChatScopeRepo {
  id: string;
  name: string;
  /** The registered root path — the read root the seats are pointed at. */
  rootPath: string;
  /**
   * (crew#899) What opening the chat found for this checkout against its upstream: `current`,
   * `refreshed` (fast-forwarded `commits` to `upstream`, because the tree was clean and had no
   * commits of its own), or `stale` (`behind` commits, NOT refreshed, `reason` says why; the seats
   * are told). ABSENT when the root is not a checkout with an upstream, and on an older daemon.
   */
  freshness?: ChatCheckoutFreshness;
}

/** {@link ChatScopeRepo.freshness} (crew#899). */
export type ChatCheckoutFreshness =
  | { state: 'current'; upstream: string }
  | { state: 'refreshed'; upstream: string; commits: number }
  | { state: 'stale'; upstream: string; behind: number; reason: string };

/**
 * What a chat's seats can see — decided at `POST /chats`, stated to the seats in their scratch
 * root's `AGENTS.md` / `CLAUDE.md`, and returned to the caller so the UI can show it. Additive:
 * older skins ignore it.
 */
export interface ChatScope {
  kind: ChatScopeKind;
  /** The project the chat is filed into, when any. */
  projectId?: string;
  /** The repositories in scope (read-only). Empty for `kind: 'none'` and `kind: 'system'`. */
  repos: ChatScopeRepo[];
  /** The seats' working directory: the chat's private scratch root under the OS temp dir. */
  cwd: string;
  /** Whether a READ-ONLY estate MCP over a code graph is attached, and why / why not. `repoLabel`
   *  is the estate label the project graph indexes the (single) scoped repo under, when the
   *  binding was repo-bound — informational; the engine binds by graph path. `action` (api-types
   *  0.35.0, F-2R2-008) names the UI action that would change a `bound: false` outcome, when one
   *  would: `projects.graph.refresh` = build the project graph from the project page. */
  graph: { bound: boolean; reason: string; repoLabel?: string; action?: ProjectGraphAction };
  /** `crew.repo` members of the project whose registry record is gone — named, not readable. (0.155.0) Also
   *  any repo in scope (project or `everything`) whose folder is missing (`repo_folder_missing`). */
  dangling: string[];
}

/** One seat's warm-up outcome on `POST /chats`. */
export interface ChatSeatOutcome {
  cliKey: string;
  ok: boolean;
  error?: string;
}

/**
 * One seat a `POST /chats` did NOT seat, and why (api-types 0.35.0, F-2R2-007): a DEFAULT seat the
 * daemon's admission dropped before the engine saw it (signed out; not admissible to a scoped chat
 * — its ACP adapter asks no permissions and arms no sandbox, or it has no ACP adapter), or a
 * REQUESTED seat (`clis`) the engine refused (`ChatSeatOutcome.ok: false`, its `error` repeated
 * here as `reason`). One list for the scope card and the thread to read.
 */
/**
 * Why a seat was not seated (api-types 0.36.0, F-A45-011): `auth` — signed out (the probe, or the
 * seat's own "no credential" report); `scope` — the scoped-chat admission rule; `bench` — benched by
 * this daemon's recent councils; `budget` — the engine did not warm it within its dispatch budget
 * (the seat timed out or was dropped at dispatch); `engine` — the engine refused it with its own
 * reason. Open-ended so a newer daemon's source parses in an older skin.
 */
export type ChatRefusalSource = 'auth' | 'scope' | 'bench' | 'budget' | 'engine' | (string & {});

export interface ChatSeatRefusal {
  cliKey: string;
  reason: string;
  /** api-types 0.36.0 (F-A45-011): the cause class. Absent on a daemon predating the field. Since
   *  0.36.0 EVERY requested-or-defaulted seat that is not in `seats` as warm has an entry — a seat
   *  the engine DROPPED at dispatch (absent from `seats` altogether) included, never a silent gap. */
  source?: ChatRefusalSource;
}

/**
 * (api-types 0.205.0, wicked-crew#1482) `POST /chats/:id/seats` body (before the chat's first
 * message). The named seats REPLACE the
 * chat's seats: the eligible roster becomes exactly the named seats that pass admission now, in
 * the order named. There is no merge mode — name the full set wanted.
 */
export interface ChatSeatsBody {
  clis: string[];
}

/** (api-types 0.205.0, wicked-crew#1482) `POST /chats/:id/seats` → 200. */
export interface ChatSeatsResponse {
  chatId: string;
  /** Admission outcome per named seat. */
  seats: ChatSeatOutcome[];
  /** The named seats that were refused, with reasons. */
  refused: ChatSeatRefusal[];
  /** `false` (with `note`) when no named seat passed admission, so the chat's seats are unchanged.
   *  Absent when the roster was replaced. */
  reseated?: false;
  note?: string;
}

/**
 * Single-seat degradation disclosure (crew#641/#650): present on `POST /chats` → 201 and on
 * `POST /chats/:id/messages` → 202 whenever exactly ONE seat is warm — refusals or not, since a
 * one-seat chat cannot disagree with itself either way. Named here so callers do not have to reason
 * about the `refused[]` array. The root cause is tracked as wicked-core#563.
 */
export interface ChatSingleSeatDegradation {
  degraded: true;
  /** The one warm seat key (e.g. `"claude"`). */
  warmed: string;
  /**
   * The seats currently ON RECORD as refused, with each reason and source — EVIDENCE, not the
   * trigger. It describes the daemon's RECORD (what the open, or the last `POST /chats/:id/seats`,
   * observed); `warmed` describes the roster NOW, and the two are different moments.
   *
   * `[]` with `refusalsKnown: true` therefore means **no refusal is on record** — NOT "no seat was
   * ever refused": a seat re-seated through `POST /chats/:id/seats` is removed from the record when
   * it warms, and a seat RELEASED mid-session (it blew its turn budget) was never refused at all,
   * yet either can leave a chat with one warm seat and an empty record. `[]` with `refusalsKnown:
   * false` means the record is GONE — see that field.
   */
  refused: ChatSeatRefusal[];
  /**
   * Whether `refused` is the record this daemon actually holds (crew#650, review follow-up). `true`
   * on every 201 (the daemon just opened the chat) and on a 202 for a chat it still holds. `false`
   * on a 202 for a chat this daemon did not open — the engine keeps a warm session across a restart,
   * the daemon's in-memory scope index does not — where `refused: []` means THE RECORD IS GONE, not
   * that nothing was refused, and `message` says so instead of asserting either way. Absent on a
   * daemon predating this field, where `[]` was ambiguous.
   */
  refusalsKnown?: boolean;
  /**
   * Human-readable summary naming the degradation, its cause, and wicked-core#563. It states only
   * what the answering route witnessed: the 201 performed the open, so it may say the chat was
   * opened with a single seat; a 202 knows the roster NOW and the refusal record and says nothing
   * about how the chat came to look this way — the one warm seat may be the survivor of a two-seat
   * chat whose other seat was released.
   */
  message: string;
}

/** `POST /chats` → 201; a seeded retry → 200, or 410 `chat_gone` if its chat was deleted (api-types 0.222.0). */
export interface ChatOpenResponse {
  chatId: string;
  seats: ChatSeatOutcome[];
  /** The resolved scope (crew#502). */
  scope: ChatScope;
  /** Present when the chat opened but its `crew.chat` filing into `projectId` failed. */
  projectAttachError?: string;
  /** Every seat that was asked for or defaulted and is NOT in `seats` as warm, with its reason
   *  (api-types 0.35.0). Empty when every seat warmed; absent on a daemon predating the field. */
  refused?: ChatSeatRefusal[];
  /**
   * crew#641/#650: present whenever exactly ONE seat is warm — the chat cannot disagree with
   * itself, which is equally true when nothing was refused (a chat opened with one seat on
   * purpose). ABSENT only when two or more seats are warm. Absent on a daemon predating this
   * field; a daemon between #641 and #650 emitted it only when `refused` was non-empty.
   */
  singleSeat?: ChatSingleSeatDegradation;
  /** (api-types 0.141.0, crew#1157) The workflow every turn runs, when the open named one. */
  workflow?: string;
  /** (api-types 0.192.0) The proposal a `seed` made (the same one on a retry with the same `requestId`). */
  proposal?: ChatProposalView;
  /** (api-types 0.192.0) The chat opened, but its seed proposal was refused (why, as `POST /chats/:id/proposals` says). */
  seedRefused?: { code: string; error: string };
  /** (api-types 0.192.0) A seeded retry: this request's chat already exists (200), answered with its proposal. */
  adopted?: true;
}

/** `POST /chats/:id/messages` → 202. */
export interface ChatMessageResponse {
  /** The seats the engine delivered the message to (warm seat keys). */
  seats: string[];
  /** The turn id stamped on every `chatDelta` / `chatReply` frame for this message. Absent on a
   *  daemon predating the turn index (crew ≥ 0.7.35). */
  turnId?: string;
  /**
   * crew#641/#650: re-stated on every turn when the chat has exactly one WARM seat — decided from
   * the warm roster, never from the seats this turn reached, and never from whether refusals are
   * still on record (a restarted daemon has none and the chat is still single-seated). ABSENT when
   * two or more seats are warm. Absent on a daemon predating this field.
   *
   * This is a statement about NOW. It never describes how the chat was opened — the single warm seat
   * may be the survivor of a multi-seat chat whose other seats were refused, re-seated or released —
   * and only `POST /chats` → 201, which performed the open, says anything about that moment.
   */
  singleSeat?: ChatSingleSeatDegradation;
  /** (api-types 0.92.0) The ask path this message launched or continued, and its answer step. */
  runId?: string;
  stepId?: string;
}

/**
 * A seat refused at `POST /chats` (api-types 0.35.0, F-2R2-007). DAEMON-SYNTHETIC: broadcast
 * straight to `/ws` once per refused seat, right after the open, so the chat thread can say why a
 * seat is missing (the studio's `chat-scope-admission` copy) — the engine emits nothing for a seat
 * it never saw. `chat` names the chat the way the engine's `chatClosed` does; `project_id` rides
 * along when the chat was filed. An anonymous object type on purpose, like the stall frames, so it
 * flows through `CoreEvent`-typed seams.
 */
export type ChatSeatRefusedFrame = {
  type: 'chatSeatRefused';
  chat: string;
  cliKey: string;
  reason: string;
  /** api-types 0.36.0 (F-A45-011): the cause class — see {@link ChatRefusalSource}. */
  source?: ChatRefusalSource;
  project_id?: string;
};

// ── Chat citations (crew#561, F-RC1-117; api-types 0.67.0) ───────────────────
//
// A seat's answer cites paths, `path:line` / `path:symbol` refs and commit SHAs, and nothing used
// to check them: on the RC1 Phase 6 re-run 2 of 26 cited SHAs existed in no repo and three line
// refs were off, rendered as plain text a reader could not tell apart from the real ones. The
// daemon verifies each citation against the very read roots it handed the seats and publishes the
// verdicts; the seat's TEXT is never edited — a skin MARKS it from these items.

/** What class of thing a citation is. */
/** `rule` (api-types 0.85.0, DC-S7): a `[rule:<id>]` the reply wrote — "cited by the step — unchecked", never a followed count. */
export type ChatCitationKind = 'path' | 'line' | 'symbol' | 'sha' | 'rule';

/**
 * The verdict on one citation.
 *  - `verified` — it exists, exactly as cited;
 *  - `corrected` — it exists, but not where the reply said (`resolved` is the real place);
 *  - `unverified` — it is not in the chat's scope (the fabricated-SHA case);
 *  - `unchecked` — the bounded pass did not reach it. NOT a claim either way.
 */
export type ChatCitationStatus = 'verified' | 'corrected' | 'unverified' | 'unchecked';

/** One citation as verified. `raw` is the token EXACTLY as it appears in the reply, so a skin can
 *  find it in the rendered text without re-parsing. */
export interface ChatCitationItem {
  raw: string;
  kind: ChatCitationKind;
  status: ChatCitationStatus;
  /** Where the thing actually is: `alpha/src/foo.ts:2069` for a corrected line ref, the repo name
   *  for a SHA, the defining line for a symbol. Absent when there is nothing to add. */
  resolved?: string;
  /** Why, in one short phrase — a skin's hover text. */
  note?: string;
}

/**
 * DAEMON-SYNTHETIC (like {@link ChatSeatRefusedFrame}): ONE frame per terminal `chatReply` of a
 * chat that has read roots, broadcast AFTER that reply (verification never delays an answer) and
 * stamped with the reply's own `turn_id`. ABSENT — never empty — when the reply cites nothing, when
 * the chat has no read roots to verify against, and for a not-ok reply (a refusal or eviction line
 * cites nothing a reader would paste). The counts match `items`; `unverifiable` counts `unverified`
 * only, so `unchecked` is never read as a fabrication.
 */
export type ChatCitationsFrame = {
  type: 'chatCitations';
  chat: string;
  cliKey: string;
  turn_id?: string;
  verified: number;
  unverifiable: number;
  corrected: number;
  unchecked: number;
  items: ChatCitationItem[];
  project_id?: string;
};

/** One live chat on `GET /chats` (FINDING-027 gap 4; scope fields with crew#502). */
export interface ChatSummary {
  chatId: string;
  /** The seats currently warm, sorted. */
  seats: string[];
  /** Seconds since the chat's last open/ensure/turn; `null` when it has no activity stamp. */
  idleSecs: number | null;
  /** The seats' working directory as the engine recorded it; absent on an engine predating scope. */
  cwd?: string | null;
  /** The estate graph the seats' read-only estate MCP is bound to; `null` ⇒ none. */
  codeGraphDb?: string | null;
  /** The repository roots in scope. */
  readRoots?: string[];
}

/**
 * `GET /chats` → 200. `chats`: the live engine / ask-path rows, unchanged. From api-types 0.137.0
 * (DES-SYSTEM-CHAT) also the paged chat HISTORY: `items` newest first by `updatedAt`, and
 * `nextCursor` to pass as `?cursor=` for the next page (`null` on the last). Query: `?limit=`
 * (1–100, default 20), `?cursor=`, `?status=open|closed|all` (default `all`). Under
 * `auth: required` only the caller's own chats are listed. ABSENT on an older daemon (no
 * `capabilities.chatList`).
 */
export interface ChatListResponse {
  chats: ChatSummary[];
  items?: ChatHistoryEntry[];
  nextCursor?: string | null;
}

/**
 * Token/cost burn of ONE seat's chat turn (api-types 0.38.0; DES-L5, crew ≥ 0.7.35 on wicked-core-ts
 * ≥ 0.7.26) — mirrors the engine's `Usage` (`workflow.rs`) as `chatReply.usage`: `null` on bridges
 * that emit no usage (pi, agy). `costUsd` is `null` when no price is known — never `0`.
 */
export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
}

/**
 * One record of a chat's persisted transcript (api-types 0.38.0; DES-L5 D-13): the daemon appends
 * the operator's message and every seat's reply to `<state home>/chats/<id>.jsonl` for the CHAT'S
 * LIFETIME (dropped on `chatClosed`, cleared at boot) and serves them on `GET /chats/:id.messages`
 * in append order. `at` is epoch millis; `turnId` is always present (only turn-stamped frames are
 * persisted). A `seat` record's `ok: false` text names the reason (a budget eviction reads
 * "exceeded the N s turn budget … target it on your next message to re-seat it").
 */
export type ChatTranscriptRecord =
  /** `attachments` (api-types 0.137.0): the files the message carried, ABSENT when none. */
  | {
      at: number;
      turnId: string;
      kind: 'user';
      text: string;
      seats: string[];
      attachments?: ChatAttachment[];
      /** (api-types 0.170.0) Sent by the chat's owner, a person (the message route's own check). Only these words count
       *  as the person's for a proposal (a demo address, a document they named). ABSENT for any other sender. */
      owner?: true;
    }
  | { at: number; turnId: string; kind: 'seat'; cliKey: string; text: string; ok: boolean; usage: ChatUsage | null }
  /**
   * The citation verdicts of the `seat` record with the same `turnId` + `cliKey` (api-types 0.68.0,
   * crew#561) — a SEPARATE record because the transcript is append-only and verification finishes
   * after the reply is stored. A reader folds it onto that reply; a skin that does not know this
   * kind ignores it (the `kind` discriminant is the extension point). Present only for a reply that
   * cited something; the live frame is {@link ChatCitationsFrame}, with the same fields.
   */
  | {
      at: number;
      turnId: string;
      kind: 'citations';
      cliKey: string;
      verified: number;
      unverifiable: number;
      corrected: number;
      unchecked: number;
      items: ChatCitationItem[];
    }
  /**
   * The decisions recorded from the operator's message of `turnId` (api-types 0.84.0, DC-S4b) — a
   * SEPARATE record, like `citations`, because derivation runs after the seats' replies are stored. A
   * reader folds it onto the turn's `user` record; a skin that does not know this kind ignores it.
   * The live frame is {@link ChatDecisionsFrame}. The seats' `wicked-decisions` blocks themselves
   * never reach the transcript (they are cut from the reply before it is persisted or broadcast).
   */
  | { at: number; turnId: string; kind: 'decisions'; items: DecisionView[] }
  /**
   * A crew-authored preface the seats received with the operator's message of `turnId` (api-types
   * 0.85.0, DC-S7): the rules remembered since they last heard from crew. Disclosed here so the
   * operator sees exactly what crew added; the `user` record keeps the operator's own words.
   */
  | { at: number; turnId: string; kind: 'system'; text: string }
  /**
   * What the seats of `turnId` were given beside the operator's words (api-types 0.169.0, DES-CHAT-ARTIFACTS-001
   * §5.1): the open artifact's copies, the run briefs, and what was refused. Written with the turn's `user` record.
   */
  | ({ at: number; turnId: string; kind: 'context' } & ChatContextBinding)
  /**
   * (api-types 0.170.0, DES-CHAT-ARTIFACTS-001 §4.2) A proposal crew resolved from a seat's `wicked-make` block in the
   * reply of `turnId`. A later `proposal` record with the same `proposal.pid` REPLACES it (a re-resolution after the
   * document's head moved); a newer pid in the same chat supersedes an open one.
   */
  | { at: number; turnId: string; kind: 'proposal'; proposal: ArtifactProposal }
  /** (api-types 0.170.0, §4.3 step 2) A person said go: what was accepted, written before anything starts. */
  | ({ at: number; turnId: string; kind: 'proposal_accepting' } & ProposalAccepting)
  /** (api-types 0.170.0) The proposal's answer: go (with what it started) or not now. */
  | ({ at: number; turnId: string; kind: 'proposal_decided' } & ProposalDecided)
  /** (api-types 0.192.0, DES-CATALOG-002 §4.6) The person's message of `turnId` holds proposal `pid` while its seat
   *  turn may revise it. Written with the message, under the lock Go takes. */
  | { at: number; turnId: string; kind: 'proposal_revising'; pid: string }
  /** (api-types 0.192.0) The hold of `turnId` on `pid` ended: its revision was published or refused, the turn wrote
   *  none, or the turn is gone (`note`: "Your change wasn't applied: say it again"). */
  | { at: number; turnId: string; kind: 'proposal_released'; pid: string; note: string | null }
  /**
   * (api-types 0.194.0, DES-CATALOG-002 §2.4, §2.5) Typed at a job's held plan without Change: the seat read the
   * person's words as a plan edit or a change of job, and wicked OFFERS it ({@link ChatPlanOffer}). An offer decides
   * nothing: only the person's press on one of its choices calls a route, bound to the plan version it was made for.
   */
  | { at: number; turnId: string; kind: 'plan_offer'; offer: ChatPlanOffer };

/**
 * (api-types 0.194.0, DES-CATALOG-002 §2.4 "Typing at the plan without Change", §2.5) wicked's offer at a job's held
 * plan, from the seat's reading of what the person typed. Crew's words, never the seat's.
 *
 * - `send_back`: "Send it back to Codex with: “add a rollback step”?" **Send it back** → `POST /runs/:runId/gate`
 *   `{approve: false, action: 'request_changes', amend: note, ord, planRev}` (the plan send-back); **No** dismisses.
 *   `note` is the person's own message, verbatim (never the seat's paraphrase).
 * - `reshape`: "That's a different job: start it again as a move?" naming the checks it would give up and the inputs it
 *   needs. **Start again** → `POST /runs/:runId/reshape` `{card, option, depth, requestId, confirmLoss: [...lost,
 *   ...lostSeats], ord, planRev}` (offered only while the run waits at its FIRST work-plan approval; a plan revised
 *   since is 409 `gate_changed`); **Keep this plan** dismisses.
 *
 * Bound to `ord` and `planRev`: a plan revised since makes the press a 409 `gate_changed` (or `reshape_after_work`),
 * and a newer offer for the same run replaces this one.
 */
export interface ChatPlanOffer {
  id: string;
  kind: 'send_back' | 'reshape';
  runId: string;
  /** The job proposal the run was launched from. */
  pid: string;
  ord: number;
  planRev: number;
  text: string;
  /** `send_back`: the person's words, as sent to the lead. */
  note?: string;
  /** `reshape`: the new shape, what it gives up, and what it still needs. */
  reshape?: {
    card: string;
    option: string | null;
    depth: 'quick' | 'standard' | 'deep' | null;
    label: string;
    command: string | null;
    lost: CatalogGateId[];
    lostSeats: Array<'distinctEvaluator' | 'distinctJudge' | 'excludeChangeAuthors' | 'notRunSeat' | 'proposalOnly'>;
    /** Labels of the required inputs the held job lacks (send them in `inputs`). */
    needs: string[];
  };
  choices: Array<{ label: string; action: 'send_back' | 'reshape' | 'dismiss' }>;
}

// ── Chat proposals (api-types 0.170.0, DES-CHAT-ARTIFACTS-001 §4, slice A2) ─────────────────────────────────────────
//
// A seat proposes an artifact job in a fenced `wicked-make` block. Crew cuts it out of the reply (it never reaches a
// reader), resolves it against its own records, and appends a `proposal` transcript record plus a `chatProposal`
// frame. The card's facts are crew's, never the seat's. Only `POST /chats/:id/proposals/:pid` (a person, the chat's
// owner) starts anything. Capabilities: `GET /health.capabilities.chatArtifacts.proposals` and one flag per operation.

// ── Job proposals: the conversation (api-types 0.192.0, DES-CATALOG-002 §2.4, §4.6; `capabilities.chatJobProposals`) ─
//
// A `job` proposal is work in a chat: a card (and option) of the v2 catalog whose resolved launch is `run`, `compose`
// or `demo` (a `document` option is an artifact `create` proposal, carrying the same conversational fields). Every
// fact on it is crew's, rendered from its own resolution: the seat's prose is a lead-in only. Only a person's Go starts
// it; a repository job launched from a chat always stops at its first plan.

/** The value of one input, the same discriminated shape in a revision and in Go's edits. */
export type ProposalInputValue =
  | { kind: 'text'; value: string }
  | { kind: 'url'; value: string }
  | { kind: 'requirements'; refs: { repoId: string; key: string }[] }
  /**
   * (DES-CATALOG-002 §2.d piece 2, CS4) The documents a job reads: chat source tokens, `attachment:<id>` (a file attached
   * to this chat) or `doc:<mount>/<doc>` (a document the person named or has open). Filled by crew from the chat's
   * attachments and the documents the person named; a typed correction replaces the list. Each is authorised by crew
   * (this chat, its project's scope) when proposed and again at Go; one that fails is struck with its reason
   * ({@link ProposalToken.documents}). At most 20.
   */
  | { kind: 'documents'; tokens: string[] }
  /**
   * (DES-CATALOG-002 §2.d piece 4, CS4) The sources a job's units may read: registered source names (`web` is crew's
   * web source). `[]` = none (the job reads its documents and repository only). Only a source whose "Agents can query"
   * switch is on in the job's project can be picked: the pick narrows the switches, never widens them. At most 20.
   */
  | { kind: 'sources'; ids: string[] };

/** What a proposal is the shape of. A person-made proposal has no `guess`. */
export interface ProposalShape {
  card: string;
  option: string | null;
  depth: 'quick' | 'standard' | 'deep' | null;
  by: 'person' | 'detected';
  source: 'chat' | 'pick' | 'command' | 'question' | 'swap' | 'suggestion' | 'reshape';
  guess?: ShapeGuess;
}

/** One input the job takes, met or missing. `choices` come from the chat's scope (a repository's id as `value`). */
export interface ProposalNeed {
  id: string;
  label: string;
  kind: CatalogInputKindV2;
  required: boolean;
  status: 'met' | 'missing';
  value?: string;
  choices?: { label: string; value: string }[];
}

/**
 * The edits of a {@link ProposalRevision}: the fields a correction may change. A field outside the type is dropped
 * with a note.
 */
export interface ProposalRevisionEdits {
  card?: string;
  option?: string | null;
  depth?: 'quick' | 'standard' | 'deep' | null;
  repoRef?: string;
  project?: string | null;
  /** Seat keys. */
  lead?: string;
  addSeats?: string[];
  removeSeats?: string[];
  inputs?: Record<string, ProposalInputValue>;
  /** Facts carried from the person's corrections into the brief (".NET 8 on Linux"). */
  detail?: { add?: string[]; remove?: string[] };
  /** A QE acceptance skip with the person's reason. Never applied from a seat's block: when the person's own message that
   *  turn answers asks for the skip (not quoted, reported or negated), wicked asks the lost-check question, quoting their
   *  reason when it appears there unquoted and otherwise asking for one; when it does not ask, QE stays (with a note).
   *  On the person route, only a press that confirms it (`confirmLoss`) applies it. */
  skipQe?: { reason: string };
  /** Take back a QE skip given earlier (QE acceptance runs again). */
  restoreQe?: true;
  /** Only on the person route: a press on the lost-check question (`true`: exactly the losses that question names), or a
   *  swap or suggestion naming what it drops (the ids its label names: check ids and seat rules). A loss beyond what the
   *  press was shown asks again. */
  confirmLoss?: true | string[];
  /** (api-types 0.234.0, crew#1884) Only on the person route, and only as the choice of wicked's `stand_in` question:
   *  this job may fill a role its helpers are short of with a labelled stand-in (consent for this job only). A seat's
   *  block, or the field on any other proposal, changes nothing (a note says so). */
  standIns?: true;
  /** (api-types 0.237.0, crew#2001) Optional. Where a job that makes a pull request delivers: the NUMBER (a positive
   *  integer; anything else is a 400) of a pull request this chat's own runs delivered on the job's repository, or
   *  `null` for a new pull request. The daemon checks a number against those runs and never takes it on trust: any
   *  other number, or one it can't check because the runs could not be read, changes nothing and a note says so. The
   *  card's suggestions carry it ("Update pull request #N instead", "Open a new pull request instead"); a seat's
   *  revision block may send it too, under the same check. Moving the job to another repository drops the pick. */
  revisesPr?: number | null;
}

/**
 * A correction of the open proposal (DES-CATALOG-002 §4.6): a swap, a suggestion or a question's choice through
 * `POST /chats/:id/proposals`, or the seat's typed revision (bound by crew to the person's message its turn answers).
 * Crew merges it by fixed rules, re-checks the result as Go does, and writes a new proposal superseding the parent.
 * A result with fewer checks than its parent is never written from a seat's block: it becomes the lost-check question.
 */
export interface ProposalRevision {
  revises: string;
  edits: ProposalRevisionEdits;
}

/** A tappable part of the sentence. `swap` is `null` for `checks` (a tap explains them; they are the card's own). */
export interface ProposalToken {
  id: string;
  /** (CS4) `documents` and `sources` tokens: a job's documents ("2 documents") and its source pick ("the web and
   *  support-pg", "no sources"). A client that does not know a kind shows the label as plain text. */
  kind: 'card' | 'option' | 'repo' | 'project' | 'seats' | 'depth' | 'checks' | 'detail' | 'documents' | 'sources';
  label: string;
  /** At most four choices, each a revision's edits; "Something else…" is the client's own. */
  swap: { choices: { label: string; edit: ProposalRevisionEdits }[] } | null;
  /** (CS4) A `documents` token: each document as crew authorised it (`struck` with the reason: the job never reads it).
   *  Removing one is a revision whose `inputs.documents` lists the rest. */
  documents?: ProposalSource[];
  /** (CS4) A `sources` token: the swap list, every source of the job's project (the web included when installed), in
   *  order. `picked`: in the pick. `reason` present: it can't be picked, and why ("agents can't query it: turn on
   *  'Agents can query' in Settings → Sources"). A change is a revision whose `inputs.sources` names the new pick. */
  sources?: ProposalSourceChoice[];
}

/** (CS4) One source a job can read, as its `sources` token lists it. */
export interface ProposalSourceChoice {
  /** The registered source name (`web`, `support-pg`): what `inputs.sources.ids` and {@link LaunchRunBody.sources} carry. */
  id: string;
  /** "the web", "support-pg". */
  label: string;
  picked: boolean;
  /** Present: the source can't be picked now, and why. */
  reason?: string;
}

/**
 * The proposal sentence, from wicked ("what Start runs"): `text` holds `{token id}` placeholders, one template per
 * card; `notes` are crew's own ("Not changed: parity stays, it is the migration's own check"); `ask` is the closing
 * question ("Start?", or the question when something is missing), never part of `text` (rev 6).
 */
export interface ProposalSentence {
  text: string;
  tokens: ProposalToken[];
  notes: string[];
  ask: string | null;
}

/** A quick reply that changes the proposal: pressing it is the person's words plus this revision. */
export interface ProposalSuggestion {
  label: string;
  edit: ProposalRevisionEdits;
}

/**
 * A question wicked asks instead of "Start?": a missing input (its choices fill it), or a revision that would lose a
 * check (`lost` names it; the lossy choice carries `confirmLoss`, which only the person route takes). `input`: the
 * answer is typed (a QE skip's reason), bound to the question by the client and sent as the choice's edit.
 * (api-types 0.234.0, crew#1884) `stand_in`: the job's Start was refused `409 stand_in_choice` (its helpers are short of
 * a role a check needs); the text is the refusal's own words, and the choice `{ standIns: true }` makes the job use
 * stand-ins (only the person's press takes it). Its other choice (`{}`) goes back to the job unchanged.
 */
export interface ProposalQuestion {
  kind: 'missing' | 'lost_check' | 'stand_in';
  text: string;
  choices: { label: string; edit: ProposalRevisionEdits }[];
  lost?: CatalogGateId[];
  /** Seat protections the change gives up (a reviewer who did not build it, the change's authors excluded, …). */
  lostSeats?: Array<'distinctEvaluator' | 'distinctJudge' | 'excludeChangeAuthors' | 'notRunSeat' | 'proposalOnly'>;
  /** The typed answer's place in the edit: `skipQe.reason`, or `inputs.<id>` (a missing text input). */
  input?: { kind: 'text'; label: string; edit: 'skipQe.reason' | `inputs.${string}` };
}

/** The starting shape (rev 6): the card's composed steps, labelled as such because the lead plans the real ones. */
export interface ProposalSketch {
  steps: { label: string; asks: boolean }[];
}

/** The seats a job runs with: who leads, and who else works or checks. */
export interface ProposalSeats {
  lead: string | null;
  keys: string[];
  label: string;
}

/** A proposal for a coming card: the release and what to do today. It has no Start. */
export interface ProposalComing {
  release: CatalogRelease;
  note: string | null;
  nearest: { card: string; option: string | null } | null;
}

/** `POST /chats/:id/proposals`: a person-made proposal (a `/` pick, a typed command, a question's choice). */
export interface PersonProposalBody {
  card: string;
  option?: string | null;
  depth?: 'quick' | 'standard' | 'deep' | null;
  /** The person's words after the command, the job's intent. */
  words?: string;
  source: 'pick' | 'command' | 'question' | 'suggestion' | 'swap';
  requestId: string;
}

/**
 * (api-types 0.197.0) One edit a person made by hand that a refine keeps. The `id` carries a hash of the value it
 * protects, so a later hand edit of the same part is a new id, kept again whatever was allowed before.
 */
export interface ProtectedEdit {
  id: string;
  /** `text` a leaf's words · `attr` an attribute of the node they edited · `added` a part they added · `gone` a part
   *  they removed · `order` their slide order. */
  kind: 'text' | 'attr' | 'added' | 'gone' | 'order';
  /** Plain words: "slide 1 · heading “Release 0.17”", "removed slide 5", "your slide order". */
  label: string;
  /** The `data-wid` it is about; `null` for the slide order. */
  wid: string | null;
  touched: boolean;
}

/** `POST /chats/:id/proposals`: a revision of the open proposal (a token swap, a suggestion, a question's choice). */
export interface PersonRevisionBody {
  revises: string;
  edits: ProposalRevisionEdits;
  source: 'swap' | 'suggestion' | 'question';
  requestId: string;
  /** A suggestion's label (the person's words). Kept on the request's digest only in 1.0; the transcript is unchanged. */
  words?: string;
}

/**
 * `POST /chats/:id/proposals` → 201 `{ view }` (a repeated `requestId` with the same body answers the same proposal;
 * another body under it is **409** `request_reused`). Only a person (403 `proposal_refused`); 404 for a chat that is
 * not the caller's; **409** `proposal_stale` for a revision whose parent is not the lineage's open proposal (superseded,
 * accepted, decided, or revising under a turn), `proposal_revising`, `card_not_available`, `catalog_changed`;
 * **400** `edits_invalid` / `card_unknown` / `card_hidden` (a hidden card is reached only by its alias, as `card`).
 */
export interface PersonProposalResponse {
  view: ChatProposalView;
}

/** `POST /chats {seed}`: a `/` pick or a command with no chat open. The chat and proposal ids derive from (the
 *  person, `requestId`), so a retry returns the same chat and proposal. Needs `requestId` and a person. */
export interface ChatSeed {
  card: string;
  option?: string | null;
  depth?: 'quick' | 'standard' | 'deep' | null;
  words?: string;
  source: 'pick' | 'command';
}

/** What a proposal makes. `create` and `demo` come from a catalog entry; `refine` changes a document; `theme` is a
 *  studio appearance patch. (api-types 0.192.0) `job`: work from the v2 catalog whose launch is a run, a compose or a
 *  demo (DES-CATALOG-002 §4.6). */
export type ArtifactProposalKind = 'create' | 'refine' | 'theme' | 'demo' | 'job' | 'onboard' | 'cut';

/**
 * (api-types 0.225.0) One change a `cut` card makes to a demo video, as the video tool's recut takes it. Ids are the
 * cut's chapter ids. `chapter-trim` is seconds of the chapter's own recording; `chapter-say` is the chapter's caption
 * words (one line, at most 2,000 characters; `""` = no caption); `chapter-drop` takes the chapter out of the video (its
 * recording is kept, so Undo brings it back). A take swap stays a hand edit.
 */
export type CutOp =
  | { op: 'chapter-rename'; chapter: string; title: string }
  | { op: 'chapter-move'; chapter: string; after: string | null }
  | { op: 'chapter-trim'; chapter: string; inSec: number; outSec: number }
  | { op: 'chapter-say'; chapter: string; say: string }
  | { op: 'chapter-drop'; chapter: string };

/** (api-types 0.225.0) A `cut` proposal's changes: the ops Go posts exactly, and crew's words for each, in order. */
export interface ProposalCut {
  /** 1 to 20, frozen with the card. */
  ops: CutOp[];
  /** One line per op, in the same order ("Drop “Setup” (Undo brings it back)"). */
  changes: string[];
}

/**
 * (api-types 0.200.0, crew 0.18.2) An `onboard` proposal: register a git repository (cloned to `checkout`), add it to a
 * project and start its onboarding, all on the person's one Go — the same path as `POST /repos {gitUrl, projectId}`.
 * `existing` names an already-registered repository with this address: Go then only adds it to the project (nothing is
 * cloned and no onboarding starts). Every field is crew's resolution; the seat only named the address and the project.
 */
export interface ProposalOnboard {
  /** The git address as it will be cloned (`https://…`, `ssh://…` or `git@host:owner/repo`). */
  url: string;
  /** The registry name (and default checkout folder name). */
  name: string;
  /** Where it is cloned, home-relative (`~/.wicked/repos/<name>`); `null` for an existing registration. */
  checkout: string | null;
  /** The project it joins; `null` = none (registered unfiled), or a project Go creates first (`createProject`). */
  projectId: string | null;
  projectName: string | null;
  existing: { id: string; name: string } | null;
  /**
   * (crew#1694) The project Go creates first, when the name given matches no project (ignoring case and spacing) and
   * `POST /projects` would take it: the trimmed name. `projectId` and `projectName` are then `null`, and `filedIn.label`
   * says "Creates the project <name>". Nothing is created before Go; a Go again after the create landed reuses that
   * project. ABSENT (or `null`) when the card joins an existing project or none.
   */
  createProject?: { name: string } | null;
}

/** One "From" chip: a source the block named, as crew resolved and authorized it. */
export interface ProposalSource {
  /** The token as crew reads it: `chat`, `page`, `message:<turnId>`, `run:<full id>`, `doc:<mount>/<doc>`,
   *  `attachment:<id>` (a run prefix the seat wrote is resolved to the full id when it can be). */
  token: string;
  /** Plain words: "this conversation", "run 29bbbfb1 · stopped", "Release note v4". */
  label: string;
  /** `struck`: the draft never sees it; `reason` says why ("run 1a2b3c4d · not named in this chat"). */
  status: 'ok' | 'struck';
  reason?: string;
  /** The project the source belongs to (`null`: Unfiled, or not a project's); absent for `chat` and `page`. A form that
   *  changes the project strikes a chip whose project differs. */
  projectId?: string | null;
}

/** "Codex and Claude Code: one writes, the other checks": two distinct eligible seats (never who writes). */
export interface ProposalHelpers {
  seats: string[];
  label: string;
}

/** "About 10–20 min · 3 agent steps · median of 4 past documents here: 9 min, $0.62". Unknown parts are left out. */
export interface ProposalTime {
  /** The catalog entry's `typicalMinutes`. */
  minutes: [number, number] | null;
  /** The catalog entry's relative cost. */
  cost: 'low' | 'medium' | 'high' | null;
  /** Agent steps of the workflow. */
  steps: number | null;
  /** Over completed runs of the same workflow on this daemon. `costUsd` only from at least 3 runs whose every agent
   *  step reported a cost (`costRuns` of them); else `null`. */
  median: { runs: number; minutes: number; costUsd: number | null; costRuns: number } | null;
  label: string;
}

/** A proposal as crew resolved it. Every line is crew's: the seat chose only the block's words. */
export interface ArtifactProposal {
  /** `<chatId>:<turnId>` for a turn's proposal (later slices add `<chatId>:redo:<runId>` / `:retry:`). */
  pid: string;
  chatId: string;
  /** The turn whose reply carried the block; `null` for a crew-made proposal (`sourceRunId`). */
  turnId: string | null;
  sourceRunId?: string;
  /** Drawn while newWorkSeats could not be read; Start must redraw the seats after repair. */
  seatsUnread?: boolean;
  kind: ArtifactProposalKind;
  /** The seat that wrote the block. */
  seat: string;
  /** The "What" line: `label` is "Slides · Domain coverage for new engineers"; `outcome` is the catalog entry's. */
  what: { entry: string | null; title: string; label: string; outcome: string | null };
  /** (api-types 0.222.0) A document job: the title in the person's words; absent = the catalog's name. */
  namedTitle?: string;
  /** The brief (create), the ask (refine), or what to show (demo), as the seat wrote it. */
  brief: string | null;
  reason: string | null;
  sources: ProposalSource[];
  /** Repositories (names), each in the chat's scope. */
  repos: string[];
  /** (api-types 0.171.0) The same repositories by registry id, in the same order (two checkouts may share a name). */
  repoRefs?: string[];
  /** (api-types 0.171.0) A crew-made retry (`sourceRunId`): the document it fills again (`<mount>/<doc>`), the same
   *  artifact as the failed attempt's. ABSENT on a turn's proposal (its document name derives from the pid). */
  artifactRef?: string;
  /** `null` for a theme (no run). */
  helpers: ProposalHelpers | null;
  /** `null` for a theme. */
  time: ProposalTime | null;
  /** "Stops for you if the check fails. The plan or an escalation may also ask." `null` for a theme, and (api-types
   *  0.196.0) for a job whose Start chooses how it runs ({@link ArtifactProposal.powerChoice}). */
  stops: string | null;
  /**
   * (api-types 0.196.0) A job whose Start chooses how it runs: this daemon has power mode, Power mode for new jobs was on
   * when it was proposed, and the job can run as a power run (a workflow run on a repository, a preset workflow). Its
   * sentence then promises no plan review and its `stops` is null: show the choice (Review plan) beside Start and send it
   * as {@link ChatProposalDecisionBody.power}. ABSENT: the Start can't choose; send no `power`, it stops at its plan.
   */
  powerChoice?: boolean;
  /** The project the result is filed in; `label` is the project's name or "Not in a project · this chat". */
  filedIn: { projectId: string | null; label: string };
  /** refine (and, api-types 0.225.0, cut): the document (`<mount>/<doc>`), its title, and the head it was proposed on. */
  target?: { ref: string; title: string; base: number };
  /** refine: the parts the seat pointed at (`data-wid`s); hand edits are kept unless the person says otherwise. */
  touches?: string[];
  /** (api-types 0.223.0) refine: the person's selected anchors, kept on a head refresh. */
  anchors?: string[];
  /** (api-types 0.223.0) refine retry: ids preselected Let this change, from the failed attempt. */
  allow?: string[];
  /**
   * (api-types 0.197.0, DES-CHAT-ARTIFACTS-001 §6.1-6.2, A5) refine: the person's own edits this revision keeps,
   * recomputed by crew from the document's version lineage on the proposal's `target.base`. Each is kept unless the
   * person lets it change (`ProposalEdits.allow` names its `id`). `touched` = the seat's `touches` or the person's
   * anchors overlap it (list those inline: "Your edit: … · Keep it / Let this change it"; the rest under "Keeping N more
   * of your edits"). Absent on a non-refine proposal; `[]` = no edits of the person's to keep.
   */
  protected?: ProtectedEdit[];
  /** theme: the partial appearance patch and the keys it changes. */
  theme?: { name: string; patch: Record<string, string | number | boolean>; changes: string[] };
  /** demo: the app address (from the person's words), the audience and what to show. */
  demo?: { url: string; audience: string | null; show: string | null };
  /** (api-types 0.200.0) onboard: the repository, where it goes and the project it joins. */
  onboard?: ProposalOnboard;
  /** (api-types 0.225.0) cut: the changes to the video `target` names, proposed on `target.base` (the video's head the
   *  seat read). Go makes one new version from exactly these ops, or none: a video changed since blocks the card. */
  cut?: ProposalCut;
  /** Go is refused with this reason ("Needs a second helper to check it"); the card shows it. `null` = Go is open. */
  blocked: string | null;
  // ── (api-types 0.192.0, DES-CATALOG-002 §4.6) a `job`, and a `create` from the v2 catalog ──
  /** What Start runs: the card, option and depth, and who chose them. */
  shape?: ProposalShape;
  /** The catalog revision and the resolution fingerprint ({@link CatalogResolved.resolution}) it was resolved against:
   *  Go refuses a changed one (**409** `catalog_changed`, with the refreshed proposal). */
  catalogRev?: string;
  resolution?: string;
  /** `run` | `compose` | `demo` for a job; `document` for a create. */
  launch?: 'run' | 'compose' | 'demo' | 'document';
  /** The card's command and the option's title (`what.label` is "Migrate or modernize · Upgrade"). */
  command?: string | null;
  needs?: ProposalNeed[];
  gate?: CatalogGateId[];
  seats?: ProposalSeats;
  /** The seat rules the card guarantees, frozen with the proposal (a later catalog never erases one unseen). */
  seatRules?: Array<'distinctEvaluator' | 'distinctJudge' | 'excludeChangeAuthors' | 'notRunSeat' | 'proposalOnly'>;
  /** The person's first words (the job's intent) and the details carried from corrections, in order. */
  words?: string;
  details?: string[];
  /** The values given for the job's other inputs (a demo's address, the requirements picked), as Go launches them. */
  inputs?: Record<string, ProposalInputValue>;
  /** A QE skip the person gave (shown in the sentence, carried in the launch). */
  skipQe?: { reason: string } | null;
  /** A coming card: no Start. */
  coming?: ProposalComing;
  sentence?: ProposalSentence;
  /** At most two. */
  suggestions?: ProposalSuggestion[];
  /** When set, the sentence ends with it and Start is absent. */
  question?: ProposalQuestion | null;
  /** (rev 6) A job's starting shape. */
  sketch?: ProposalSketch;
  /** (rev 6) The proposal this one revises (`null` for a root), and the lineage's root pid: one job across swaps,
   *  corrections, a change of launch kind and a reshape. */
  revises?: string | null;
  lineage?: string;
  /** The person's message (its `turnId`) a typed revision answers. */
  answers?: string;
  /** A person-made proposal's request (`requestId` and a digest of its body): a retry answers the same proposal. */
  request?: { id: string; digest: string };
  /** (§2.5) A reshape: the held run this replaces (its `retryOf`), and reduced assurance carried over only when the
   *  held run had it (disclosed). */
  reshapes?: string;
  reducedAssurance?: true;
  /** (api-types 0.234.0, crew#1884) The person chose stand-ins for this job (their press on the `stand_in` question):
   *  its Start launches with `standIns: true`. A later revision drops it (a changed job is asked again). */
  standIns?: true;
  /** (§2.5) The held run's plan was answered Reject for this reshape (a retry after that launches the replacement). */
  heldRejected?: true;
  /** (api-types 0.194.0) The held plan this reshape was offered for (a `plan_offer`'s `ord` and `planRev`): its Reject is
   *  bound to that version, so a plan revised since is 409 `gate_changed`, never rejected unseen. */
  heldPlan?: { ord: number; planRev: number };
  /**
   * (crew#1840) A job asked to change a pull request a run of this chat delivered (on the job's repository): Go
   * launches it with `revisesPr: number` and `deliver: "pr"`, so its work is pushed onto that pull request's branch and
   * no new one is opened. The sentence says so. ABSENT: the job opens a pull request of its own (when it makes one).
   */
  revisesPr?: { number: number; url: string; runId: string };
  /** (api-types 0.237.0, crew#2001) Optional. The pick of where this job delivers (`ProposalRevisionEdits.revisesPr`),
   *  kept across revisions on the same repository: a delivered pull request's number (`revisesPr` is then set, or, when
   *  the chat's runs could not be read to check it, the card is `blocked` until they can) or `'new'` (Go launches with
   *  `deliver: "pr"`). ABSENT: read from the job's words (crew#1840). */
  prChoice?: number | 'new';
  /** (§2.5) What else a reshape launches with, from the held run's launch envelope. */
  relaunch?: Pick<LaunchEnvelope, 'deliver' | 'deliverGate' | 'campaignId' | 'groupLabel' | 'revisesPr' | 'forceQeAcceptance' | 'clisJson'>;
}

/**
 * What a person may change before Go (typed per kind; crew re-checks every edit with the rules of §4.2). Crew takes
 * `title`, `brief`, `sources`, `helpers`, `repos` and `project` on a create (api-types 0.171.0, slice A3: New document's
 * "answer this proposal" mode), `ask` and `helpers` on a refine, `name` and `patch` on a theme, and `audience`, `show`
 * and `helpers` on a demo; `url` and `allow` are refused (400 `edits_invalid`) until the slices whose forms edit them.
 * `project` changes only in a chat filed in no project: then every source, repository and turn of the conversation is
 * re-checked against the target project, and what is outside it is struck (a `message:` source whole, when any of its
 * records is outside). `repos` must be in the chat's scope (and, with a target project, members of it). A source or
 * repository the person adds that cannot be used is refused, never dropped. An interrupted (accepting) proposal
 * resumes with its accepted choices: only its `helpers` may change.
 */
export interface ProposalEdits {
  /** create */
  title?: string;
  brief?: string;
  sources?: string[];
  repos?: string[];
  project?: string | null;
  /** refine */
  ask?: string;
  /** refine: the `ProtectedEdit.id`s the person lets this revision change (each must be on the card; api-types 0.197.0
   *  accepts it on Go). Only these are released, and only when the revision lands. */
  allow?: string[];
  /** theme */
  name?: string;
  patch?: Record<string, string | number | boolean>;
  /** demo */
  url?: string;
  audience?: string;
  show?: string;
  /** any kind with a run */
  helpers?: string[];
  /** (api-types 0.192.0) job: merged by the revision rules before Go (a change that loses a check is refused). */
  option?: string | null;
  depth?: 'quick' | 'standard' | 'deep' | null;
  repoRef?: string;
  seats?: string[];
  inputs?: Record<string, ProposalInputValue>;
}

/** What the accepted proposal is named by: the artifact, and the run derived from the pid. */
export interface ProposalIdentity {
  /** `<mount>/<doc>`: the document a create makes (its name derived from the pid) or a refine changes; `null` for a
   *  theme or a demo. */
  artifactRef: string | null;
  /** A name-based UUID of the pid: the launch's `sessionId`, so a retry can only adopt it. */
  runId: string;
}

/** What Go started. */
export interface ProposalResult {
  runId: string;
  artifactRef: string | null;
  /** Found already launched (a retry, a second tab) and adopted rather than started again. */
  adopted: boolean;
  /** The test configuration's recording stub took it: nothing was started. */
  stub: boolean;
  /** (api-types 0.225.0) cut: the video's version Go made (or a retry found it had made). ABSENT for every other kind;
   *  `runId` is then only the Go's identity (a cut starts no run). */
  version?: number;
}

export interface ProposalAccepting {
  pid: string;
  /** The person's actor id. */
  actor: string;
  edits: ProposalEdits | null;
  /** The effective proposal after the edits were applied and checked. */
  resolution: ArtifactProposal;
  identity: ProposalIdentity;
}

export interface ProposalDecided {
  pid: string;
  actor: string;
  decision: 'go' | 'not_now';
  /** `null` for not now. */
  result: ProposalResult | null;
}

/** A proposal folded from its records. */
export interface ChatProposalView {
  proposal: ArtifactProposal;
  /** `accepting`: Go was recorded and its result was not (an interrupted Go: "Go again" resumes the same identity). */
  /** (api-types 0.192.0) `revising`: a typed correction is in flight (the person's message is written and its seat turn
   *  has not settled): Go answers **409** `proposal_revising` until it does. */
  state: 'open' | 'revising' | 'accepting' | 'decided' | 'superseded';
  /** (api-types 0.192.0) The turn whose message holds it, while `revising`. */
  revisingTurn?: string;
  /** (api-types 0.192.0) crew's word on the last hold that ended without a change ("Your change wasn't applied: say it
   *  again"), until a newer proposal replaces it. */
  note?: string;
  decision?: 'go' | 'not_now';
  result?: ProposalResult | null;
  /** Unix millis of the decision. */
  decidedAt?: number;
}

/** `POST /chats/:id/proposals/:pid` body. */
export interface ChatProposalDecisionBody {
  decision: 'go' | 'not_now';
  edits?: ProposalEdits;
  /** Accept reduced assurance on a job's Go. Else 400 `reduced_assurance_not_applicable`.
   * A refused launch's `retryWith: { reducedAssurance: true }` can be sent with Go again. */
  reducedAssurance?: boolean;
  /**
   * (api-types 0.196.0, operator ruling 2026-11-06) How a JOB's Start runs: `true` = a power run (one orchestrator
   * session, no plan-approval gate; the deliver gate and what policy requires still hold), `false` = it stops at its
   * first plan. ABSENT = it stops at its first plan, exactly as before. Send only where `chatJobPower` is true, only with
   * `decision: 'go'` on a `job` proposal (else 400 `power_not_applicable`). `true` is honoured only when this daemon can
   * run THIS job as a power run (a workflow run on a repository, a preset workflow, an engine with power mode) and its
   * Power mode for new jobs (`powerModeDefault`) is on: chat starts follow the setting. Else 409 `power_unavailable`
   * with the reason, and nothing is recorded or started. If that changes between this check and the engine call (the
   * launcher checks again, as does the launch itself), the launch's own refusal is answered (api-types 0.217.0: 409
   * `power_unavailable`, the card reopened; a launcher-side refusal with no code stays 502 `launch_failed`, the
   * proposal interrupted, and Go again resumes it with that press's choice). Never run phased silently. Where a job's
   * Start can choose (power mode and the setting on, the job fits), its `sentence` promises no plan review and its
   * `stops` is null: the client shows the choice beside Start.
   */
  power?: boolean;
}

/**
 * `POST /chats/:id/proposals/:pid` → 200: the proposal as decided (a repeat of the same decision answers the stored
 * result again, so a lost response is safe to retry). Only a person answers: under `auth: required` a worker, agent or
 * system token is refused; under `auth: off` every request is the local person (the daemon's documented local-mode
 * posture, as for gates). Refusals carry `code`: 403 `proposal_refused` (not a person),
 * 404 (no such chat or proposal, or a chat that is not the caller's under `auth: required`: its existence is not
 * disclosed), 409 `proposal_superseded` | `proposal_decided` | `proposal_blocked` | `operation_unavailable` |
 * `chat_busy` | `document_busy` | `source_gone` | `helper_unavailable` | `chat_gone` | `proposal_reresolved` (the
 * document moved: `view.proposal` is the fresh one), 400 `edits_invalid`, 502 `launch_failed` (accepting stays
 * recorded; Go again resumes the same identity). (api-types 0.192.0) A job's Go adds 409 `proposal_revising` (a
 * correction is in flight), `proposal_reopened` (a gone turn's hold was released: look again), `catalog_changed` (the
 * refreshed proposal is the `view`), `card_not_available`, `proposal_stale`, and for a reshape the held plan's own
 * answers (`reshape_after_work`, `gate_changed`). (api-types 0.196.0) `power` adds 400 `power_not_applicable` and
 * 409 `power_unavailable`. (api-types 0.217.0) A typed 4xx launch refusal passes through its status, `code`,
 * `error`, `excluded` and `retryWith`, with an open `view` so Start can be tried again. `reducedAssurance` adds
 * 400 `reduced_assurance_not_applicable` on a non-job or with Not now. A 409 carries the current `view` when there is one.
 */
export interface ChatProposalDecisionResponse {
  view: ChatProposalView;
}

/**
 * (crew#1695) A refused `POST /chats/:id/proposals/:pid` (see {@link ChatProposalDecisionResponse} for the codes).
 * `acceptingAt` is on every refusal that follows THIS Go's `proposal_accepting` record (502 `launch_failed`, a typed
 * launch refusal, and a `chat_gone` after it): that record's `at`, so a client marks only the Go it pressed as stopped,
 * never a newer accepting record another tab wrote meanwhile. ABSENT on a refusal before anything was recorded.
 */
export interface ChatProposalDecisionRefusal {
  code?: string;
  error: string;
  view?: ChatProposalView;
  excluded?: unknown;
  retryWith?: { reducedAssurance: true };
  acceptingAt?: number;
}

/**
 * `/ws` (api-types 0.170.0): a proposal record was appended to chat `chat` (the same record the transcript holds).
 * `project_id`: the chat's project, when it has one. A `type` alias (like the daemon's other synthetic frames) so it
 * satisfies {@link CoreEvent}'s index signature.
 */
export type ChatProposalFrame = {
  type: 'chatProposal';
  chat: string;
  turn_id: string;
  record: Extract<ChatTranscriptRecord, { kind: 'proposal' | 'proposal_accepting' | 'proposal_decided' | 'proposal_revising' | 'proposal_released' | 'plan_offer' }>;
  project_id?: string;
};

/**
 * `/ws` (api-types 0.171.0, DES-CHAT-ARTIFACTS-001 §6.2, slice A3): a proposal-bound attempt ended without landing — the
 * engine run failed or was stopped, crew's landing check refused it (no draft file, the document floor, a source file
 * changed during the run, the announce), or a daemon restart interrupted it. The run's DTO carries the same
 * `landing_failed`, the chat and the document are released, and the chat holds a retry proposal
 * (`<chatId>:retry:<session>`, a `chatProposal` frame).
 */
export type RunLandingFailedFrame = { type: 'landingFailed'; session: string; artifact_ref: string; reason: string };

// ── System chat: history, close, attachments (api-types 0.137.0, DES-SYSTEM-CHAT "Crew") ────────
//
// The floating system chat's past-chats rail, its Close, and its uploads. Capabilities:
// `GET /health.capabilities.chatList` (the history list, `POST /chats/:id/close`,
// `GET /chats/:id/messages`) and `.chatAttachments` (`POST /chats/:id/attachments` and
// `ChatMessageBody.attachments`). A chat's history is kept until `DELETE /chats/:id`, which still
// ends the chat AND deletes its history and attachments; `POST /chats/:id/close` ends it and keeps both.

/** The page a chat was started on: studio's route and its human label ("Run 9b43ee44"). */
export interface ChatStartedOn {
  route: string;
  label: string;
}

/** One past or open system chat, as the history list shows it. */
export interface ChatHistoryEntry {
  /** The chat id: `GET /chats/:id/messages` reopens it, `POST /chats/:id/close` ends it. */
  id: string;
  /** The first operator message, whitespace-collapsed and cut at 80 characters (an ellipsis
   *  included); "New chat" before the first message. */
  title: string;
  /** Where the chat was started, when the opener said (`ChatOpenBody.startedOn`); else `null`. */
  startedOn: ChatStartedOn | null;
  /** The CLI that answers (the chat's primary agent once known, else the operator's choice, else
   *  its first eligible seat); `null` when none was seated. */
  cli: string | null;
  /** ISO-8601. */
  createdAt: string;
  /** ISO-8601 of the newest message (or of the open, before any). */
  updatedAt: string;
  /** Operator messages plus seat replies (prefaces, citations and decision records excluded). */
  messageCount: number;
  /** Files uploaded to the chat. */
  attachmentCount: number;
  /** `open`: live on this daemon; `closed`: ended (Close, idle, or a daemon restart), history kept. */
  status: 'open' | 'closed';
  /** ISO-8601 of the end; present with `status: 'closed'`. */
  closedAt?: string;
}

/** `GET /chats/:id/messages` → 200 (404 for an id with no history). An open chat answers its live
 *  transcript; a closed one its kept history. Same records as `ChatDetailResponse.messages`. */
export interface ChatMessagesResponse {
  chat: ChatHistoryEntry;
  messages: ChatTranscriptRecord[];
  attachments: ChatAttachment[];
}

/** `POST /chats/:id/close` → 200: the chat is ended (its seats released, its run cancelled) and its
 *  history and attachments are kept. Idempotent: closing a closed chat answers its entry again. */
export interface ChatCloseResponse {
  ok: true;
  chat: ChatHistoryEntry;
}

/** `POST /chats/:id/close` → **502** when the chat's run could not be cancelled: the chat IS closed
 *  and its history kept, but its run may still be running — cancel it from the run (`runId`). */
export interface ChatCloseCancelFailed {
  error: string;
  runId: string;
  chat: ChatHistoryEntry;
}

/** What an attachment is to a seat: an image (png, jpeg, gif, webp), text (UTF-8), or a pdf. */
export type ChatAttachmentKind = 'image' | 'text' | 'pdf';

/** One uploaded file. Stored under the state home (`<state home>/chats/attachments/<chat>/`),
 *  removed with its chat on `DELETE /chats/:id`. */
export interface ChatAttachment {
  id: string;
  chatId: string;
  /** The uploaded file name, sanitized (no path). */
  name: string;
  /** The verified media type (`image/png`, `text/plain`, `application/pdf`, …). */
  mediaType: string;
  kind: ChatAttachmentKind;
  bytes: number;
  sha256: string;
  /** ISO-8601. */
  createdAt: string;
}

/** The caps an upload and a message are held to (also on every 413). */
export interface ChatAttachmentLimits {
  /** One file, bytes. */
  maxFileBytes: number;
  /** All files one message references (and one upload request carries), bytes. */
  maxMessageBytes: number;
  /** Files per message (and per upload request). */
  maxFiles: number;
  /** The media types accepted. */
  mediaTypes: string[];
}

/** `POST /chats/:id/attachments` (multipart/form-data, one or more file parts) → 201. */
export interface ChatAttachmentUploadResponse {
  attachments: ChatAttachment[];
  limits: ChatAttachmentLimits;
}

/**
 * An upload or a send refused over an attachment: 413 `attachment_too_large` (one file over
 * `maxFileBytes`) or `attachments_too_large` (the request or the message over `maxMessageBytes`, or
 * over `maxFiles`); 415 `attachment_type` (not an image, UTF-8 text or pdf, or its bytes do not
 * match its type); 404 `attachment_unknown` (a message names an id this chat does not have); 400
 * `attachment_malformed` (not multipart, or no file part).
 */
export interface ChatAttachmentError {
  error: string;
  code: 'attachment_too_large' | 'attachments_too_large' | 'attachment_type' | 'attachment_unknown' | 'attachment_malformed';
  /** The file the refusal is about, when one. */
  name?: string;
  bytes?: number;
  limits: ChatAttachmentLimits;
}

/** `POST /chats/:id/messages` body (named in api-types 0.137.0; `text` and `targets` unchanged). */
export interface ChatMessageBody {
  text: string;
  targets?: string[];
  /** (api-types 0.137.0) Ids from `POST /chats/:id/attachments` this message carries (at most
   *  `maxFiles`, together at most `maxMessageBytes`). Each reaches the answering seat as a read-only
   *  file: a path it can open (images as images where the CLI reads them) plus, for text and pdf,
   *  the extracted text. Send only when `GET /health.capabilities.chatAttachments === true`. */
  attachments?: string[];
  /**
   * (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §5.1) What studio shows beside the message: the artifact open on the
   * surface it was sent from, the tab's appearance, and studio's page summary. Send only when
   * `GET /health.capabilities.chatArtifacts.context === true`. Crew checks the chat's owner and scope before it
   * reads anything; the seat gets labelled copies (data, never instructions), and the turn's `context` transcript
   * record says what it was given.
   */
  context?: ChatMessageContext;
  /** (api-types 0.192.0, DES-CATALOG-002 §4.6) What this client renders: `['job']` once it draws job proposals. Crew makes
   *  job proposals only for a chat whose newest declaration accepts them. Send only where `chatJobProposals` is true.
   *  (api-types 0.200.0) `'onboard'`: it draws onboard proposals; send only where `chatArtifacts.onboard` is true.
   *  (api-types 0.225.0) `'cut'`: it draws cut proposals; send only where `chatArtifacts.cut` is true. */
  accepts?: Array<'job' | 'onboard' | 'cut'>;
}

/** {@link ChatMessageBody.context} (api-types 0.169.0). */
export interface ChatMessageContext {
  /** crew#1463: studio's answer instructions (at most 4,096 characters), separate from the person's words and
   *  context data; they cannot widen the chat's scope or override its rules or higher instructions. */
  instructions?: string;
  /** The artifact on the surface the message was sent from (inline, pane, Made or full screen). */
  artifact?: ChatArtifactContext;
  /** The tab's effective appearance (DES §9), sent when `chatArtifacts.theme` is advertised. */
  appearance?: ChatContextAppearance;
  /**
   * Studio's page summary (the context pack), kept apart from the person's typed words. Crew labels it as studio's
   * and reads from it only the run of the page it describes and the runs added as chips. At most 32,768 characters.
   */
  page?: string;
}

/** {@link ChatMessageContext.artifact} (api-types 0.169.0). */
export interface ChatArtifactContext {
  /** `<mount>/<doc>`: the mount is a project id or `_unfiled`; the doc is the interactive document name. */
  ref: string;
  /** The version the person is looking at (≥ 0: a document's first version is 0), read after the editor's in-flight
   *  writes finished. */
  version: number;
  /** The `data-wid` of each part the person selected (at most 16). */
  anchors?: string[];
}

/** {@link ChatMessageContext.appearance} (api-types 0.169.0): studio's appearance scalars, plus an active preview. */
export interface ChatContextAppearance {
  theme?: string;
  accent_h?: number;
  accent_s?: number;
  accent_l?: number;
  ambient?: boolean;
  ambient_still?: boolean;
  /** The name of the theme proposal being previewed, when one is. */
  previewOf?: string;
}

/**
 * What one turn's seats were given (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §5.1 "Bindings kept"): the `context`
 * transcript record. Paths are relative to the chat's scratch root. A reader folds it onto the turn's `user` record; a
 * skin that does not know this kind ignores it.
 */
export interface ChatContextBinding {
  /** crew#1463: studio's instructions rode this turn; their text stays out of the transcript. */
  instructions?: true;
  /** The open artifact, when the message carried one in scope. */
  artifact?: {
    ref: string;
    title: string;
    kind: string;
    /** The version the person was looking at, and the latest when the turn was sent. */
    viewed: number;
    head: number;
    /** `null` for an Unfiled document. */
    projectId: string | null;
    /** The copies the seat read: `open/<mount>__<doc>-v<n>.html`. When the version they look at is missing or could
     *  not be copied, only the latest's copy is here, and `viewed` still says what they asked about. */
    copies: string[];
    anchors: string[];
  };
  /** The run briefs the seat was given: `context/run-<id>-<sha8>.md` (named by content, so a later brief of the same
   *  run never replaces these bytes), with the sha256 of the brief as written. */
  runs: Array<{ id: string; status: string; brief: string; sha256: string }>;
  /** What was named but not read, and why ("not in this chat's project", "no such run on this daemon"). */
  refused: Array<{ token: string; reason: string }>;
  /** Every run and document the person has named in this chat up to this turn. On later turns a run is kept while it
   *  is still on this daemon and in the chat's scope, a document while it is in the chat's scope; an earlier brief is
   *  offered again only while its file still holds the bytes its sha256 records. */
  named: { runs: string[]; docs: string[] };
  /** Studio's page summary rode as `context.page` (true), never mixed into the person's words. */
  page: boolean;
}

/** `GET /chats/:id` → 200. */
export interface ChatDetailResponse {
  chatId: string;
  seats: string[];
  /** The scope recorded at open; `null` for a chat this daemon did not open (or after a restart). */
  scope: ChatScope | null;
  /** The seats refused at open (api-types 0.36.0, F-A45-011) — the same list the 201 carried, so
   *  the admission copy survives a reload; `null` for a chat this daemon did not open; absent on a
   *  daemon predating the field. */
  refused?: ChatSeatRefusal[] | null;
  /**
   * The chat's transcript so far (api-types 0.38.0, additive; DES-L5, crew ≥ 0.7.35) — `[]` for a
   * chat with no persisted turn yet; ABSENT on a daemon predating the field (a rejoin then shows
   * "session continues" without history). Unbounded — a reply may be up to the engine's cap.
   */
  messages?: ChatTranscriptRecord[];
  /**
   * (DES-ASK-TEAM-CHAT-001 §5.1; api-types 0.92.0) The chat's path once its first message
   * launched it: the run, the PA and how it was picked, the reviewer member (null until one
   * attached) and the helpers that answered. Absent before the first message and on a daemon
   * without `capabilities.askPath`.
   */
  path?: ChatPathView;
}

/** (api-types 0.92.0) A chat's ask path — see {@link ChatDetailResponse.path}. */
export interface ChatPathView {
  runId: string;
  /** The primary agent's seat key, `null` until `path.started` has been seen. */
  pa: string | null;
  selection: 'chosen' | 'random';
  reviewer: string | null;
  helpers: string[];
  /** The answer step the last message added (`answer-N`). */
  stepId: string;
  /**
   * (api-types 0.97.0, IG1-crew-1) The PA's governance mode for the ask's scope — what fences its
   * tool calls — derived from the engine's class as the run reports it (`path.started.governance`,
   * `member.joined.governance_class`). Absent until the PA is known, and on a daemon before it.
   */
  governance_mode?: SeatGovernanceMode;
}

// ── Project code graph (DES-PROJECT-001; the co-located multi-repo graph) ──────
//
// A project's `crew.repo` members indexed into ONE wicked-estate database, each under a stable
// label, so one query answers over every repo the project contains.
//
// THE LIMIT, stated on the wire because it is not obvious from the results: this is CO-LOCATION,
// NOT LINKAGE. estate resolves edges within a labelled repo's own nodes only, exactly as if each
// repo sat in its own database. `studio → wicked-crew-api-types → crew` does NOT traverse; what
// these shapes carry is per-repo results gathered in one place, with the repo named on every hit.
// Every response repeats it in `linkage` + `note` so a consumer cannot read a cross-repo answer as
// a cross-repo TRACE.

/**
 * `co-located`: per-repo results gathered into one answer, never a cross-repo trace.
 * `linked` (api-types 0.202.0, wicked-estate >= 0.34.0): THIS answer traversed at least one
 * cross-repo package link that `wicked-estate link` proved from package identity; every such step is
 * listed in `crossings`, with its evidence, and each dependent reached through one names it in
 * `via_crossing`. Hits not reached through a crossing are still per-repo results.
 */
export type ProjectGraphLinkage = 'co-located' | 'linked';

/**
 * (api-types 0.202.0) One step of an answer from one repo into another, through a package link
 * (wicked-estate `link`, slice X1). `evidence` is estate's, verbatim: `identity` (`path`,
 * `git-source`, `registry-source`, `registry-source(version-only)`), `package`, `ecosystem`,
 * `confidence`, `ranks` (`package-manifest`), `skew`, `consumer_version` / `provider_version`.
 */
export interface ProjectGraphCrossing {
  id: string;
  depth: number;
  from: { repo: string; symbol: string };
  to: { repo: string; symbol: string };
  hops: Array<{ kind: string; resolved_by: string }>;
  evidence: Record<string, unknown>;
}

/**
 * (api-types 0.202.0) What the refresh's final `wicked-estate link` did, ABSENT when the installed
 * estate cannot link (< 0.34.0). `error` set or `incomplete` non-empty ⇒ nothing new was published:
 * answers keep the PREVIOUS link generation's links, marked stale (`link_stale` on the answer).
 */
export interface ProjectGraphLinkRun {
  generation?: number;
  links?: number;
  replayed?: boolean;
  links_by_identity?: Record<string, number>;
  /** "Possible" items by reason (`dep:provider-unverified`, `dep:undeclared`, ...): not links. */
  boundaries_by_reason?: Record<string, number>;
  incomplete?: string[];
  error?: string;
}

/**
 * Why a project graph cannot answer, or the terms on which it can.
 *
 * - `ready` — indexed, two or more repos.
 * - `ready-single-repo` — indexed, exactly one repo: answers are correct but can never be
 *   cross-repo, which a caller asking a project-scoped question needs told.
 * - `no-repo-members` — the project has no `crew.repo` member. Not an error and not an empty
 *   graph: there is nothing to build one from.
 * - `not-indexed` — it has repo members and no database yet. `POST /projects/:id/graph/refresh`
 *   is the fix, and the `detail` says so.
 * - `engine-too-old` — the running wicked-core addon does not publish `code_graph_db` on the repo
 *   record (wicked-core#170), so its repo-record contract predates this surface.
 */
export type ProjectGraphState =
  | 'ready'
  | 'ready-single-repo'
  | 'no-repo-members'
  | 'not-indexed'
  | 'engine-too-old';

/** One member repo's standing in the project graph. */
export interface ProjectGraphRepo {
  /** Registry id (`RepoEntry.id`) — the member ref this came from. */
  repoId: string;
  /** The estate label its rows carry, and the prefix on every `file` path it contributes. */
  label: string;
  rootPath: string;
  /** `false` ⇒ its symbols are NOT in the graph; `reason` says why and results stay partial. */
  indexed: boolean;
  /** Commit indexed, when git could answer. */
  head?: string;
  /** Unix millis of the index that put these rows in. */
  indexedAt?: number;
  /**
   * Present when `indexed` is false: registry miss, index failure, never refreshed, or the rows
   * under this label were indexed from a DIFFERENT root than the registry now names (a repo that
   * moved — wicked-estate binds a label to the root it first saw and refuses to rebind it, so the
   * graph keeps the old checkout's symbols until the project graph is rebuilt).
   */
  reason?: string;
  /**
   * The action that actually resolves THIS cause, when one action does. Carried per-row because
   * the causes do not share a remedy: "never refreshed" and "attached since the last refresh" are
   * fixed by a refresh, a DANGLING member ref is not (the registry no longer knows the ref, so a
   * refresh indexes nothing new), and a MOVED root needs a rebuild when estate refuses to rebind
   * the label. Absent ⇒ no single action fixes it, or `reason` already spells the remedy out.
   * Never assume a refresh: telling an operator mid-incident to run one that cannot work costs
   * them the time it takes to run it and the trust to believe the next message.
   */
  remedy?: string;
}

/** `GET /projects/:id/graph` — what the project graph holds and what it cannot answer. */
/** The UI action that resolves a project-graph state or a declined binding (api-types 0.35.0):
 *  `projects.graph.refresh` = `POST /projects/:id/graph/refresh`, surfaced as the project page's
 *  build/refresh control. */
export type ProjectGraphAction = 'projects.graph.refresh';

export interface ProjectGraphStatus {
  projectId: string;
  state: ProjectGraphState;
  /** One sentence naming the state's cause and its remedy, in the operator's words — never a raw
   *  route (F-2R2-008); the route rides on `action`. Always present, never empty. */
  detail: string;
  /** Present when one UI action resolves the state (today: `not-indexed` with registered members
   *  → `projects.graph.refresh`). Absent when no single action does (dangling-only members, no
   *  members, or a graph that is already built). api-types 0.35.0. */
  action?: ProjectGraphAction;
  /** Absolute path of the co-located database; `null` when there is none to point at. */
  dbPath: string | null;
  repos: ProjectGraphRepo[];
  /** Member repos absent from the graph — any answer is PARTIAL while this is non-empty. */
  missingRepos: string[];
  /** Labels still in the database whose repo is no longer a member; excluded from results. */
  staleRepos: string[];
  linkage: ProjectGraphLinkage;
  note: string;
  /** Unix millis of the last refresh; `null` when never refreshed. */
  updatedAt: number | null;
  /** (api-types 0.203.0, wicked-crew#1481) The refresh as this daemon runs it: running now (with its budget and the
   *  member being indexed) or idle, and the last failure. ABSENT when no refresh ran since the daemon started. */
  refresh?: ProjectGraphRefreshState;
}

/**
 * (api-types 0.203.0, wicked-crew#1481) One member repo's index budget: how long one `wicked-estate index` of it may
 * run, sized by the engine from the files `git ls-files` lists (`max(120 s, files × 0.30 s) × 1.15`). A project
 * refresh's budget is the sum over its member repos.
 */
export interface IndexBudgetInfo {
  /** Milliseconds. */
  budgetMs: number;
  /** The files it was sized from; `null` when the engine did not say. */
  trackedFiles: number | null;
}

/** (api-types 0.203.0, wicked-crew#1481) Why the last project refresh did not fully land. */
export interface ProjectGraphRefreshFailure {
  /** Unix ms. */
  at: number;
  /** The member repo that failed; `null` when the refresh itself failed before or around the indexes. */
  repoId: string | null;
  label: string | null;
  error: string;
  /** The member's index ran past its budget and was stopped. */
  timedOut: boolean;
  /** The budget it ran against (ms), when one was sized. */
  budgetMs: number | null;
}

/**
 * (api-types 0.203.0, wicked-crew#1481) A project graph refresh as this daemon runs it, for the project page: a
 * surface shows `budgetMs` against the time since `startedAt` while `state` is `refreshing`, and the member being
 * indexed against its own budget (`repoStartedAt` / `repoBudgetMs`).
 */
export interface ProjectGraphRefreshState {
  state: 'idle' | 'refreshing';
  /** When the running (or last) refresh started — unix ms. */
  startedAt: number;
  /** When the last refresh ended — unix ms; `null` while the first one runs. */
  finishedAt: number | null;
  /** The refresh's budget (ms): the sum of every member repo's index budget; `null` until it is sized. */
  budgetMs: number | null;
  /** The member being indexed now; `null` when none is (idle, or between members). */
  repoId: string | null;
  repoStartedAt: number | null;
  repoBudgetMs: number | null;
  /** The last refresh's failure (the last member that failed, or the refresh's own error); `null` once a refresh
   *  lands with no failure. */
  lastFailure: ProjectGraphRefreshFailure | null;
}

/**
 * `POST /projects/:id/graph/refresh` body. Optional — an empty body is the plain incremental
 * refresh.
 *
 * `force: true` exists for MIGRATION, not for routine use: the plain refresh skips any member repo
 * whose clean checkout is still at the HEAD the manifest recorded, so after a wicked-estate upgrade
 * an UNCHANGED repo never re-indexes and its rows keep the old binary's id scheme and unresolved
 * accounting (ENGINE-CONTRACT §2.1) indefinitely. Force bypasses that skip for every member repo
 * AND passes `--force` to `wicked-estate index`, so estate performs a full re-extract even when its
 * own incremental digest would skip. Expect it to take as long as the project's first build.
 */
export interface RefreshProjectGraphBody {
  /** Re-index every member repo, bypassing the clean-HEAD skip and estate's digest skip. */
  force?: boolean;
}

/**
 * One member repo's outcome in a refresh — why it did or did not index. `skipped-head-unchanged`
 * is the row an operator reads when asking why a repo did not migrate after an estate upgrade:
 * the plain refresh trusts a clean checkout at the manifest's HEAD, so only `force` (or a new
 * commit) makes that repo re-index.
 */
export interface ProjectGraphRefreshRepo {
  repoId: string;
  /** The estate label its rows carry. */
  label: string;
  /** What this refresh did with the repo. */
  action: 'indexed' | 'skipped-head-unchanged' | 'failed';
  /**
   * Bounded tail (last 2 KiB) of `wicked-estate index` stderr, present when the binary said
   * anything — notably estate's id_scheme migration notice explaining why a refresh that used to
   * skip in a second ran a full re-extract for minutes.
   */
  stderrTail?: string;
  /** Present when `action` is `failed` — the same message the `failed` array carries. */
  error?: string;
  /** (api-types 0.203.0, wicked-crew#1481) The index ran past its budget and was stopped (`action: 'failed'`). */
  timedOut?: true;
  /** (api-types 0.203.0) The member's index budget, present whenever an index ran (`indexed` or `failed`). */
  budget?: IndexBudgetInfo;
}

/** `POST /projects/:id/graph/refresh` — an incremental (re)build, repo by repo. */
/**
 * (api-types 0.201.0, crew 0.18.3) A run that holds a repo's code map at its base, so the repo watcher waits for it:
 * `executing` = a run actively working on the repo (its floor reads the map at its base); `domain-mapping` = a
 * `domain-extraction` run, executing or parked (its pages read the map with no base check, wicked-core#1230).
 */
export interface RepoWatchHold {
  runId: string;
  reason: 'executing' | 'domain-mapping';
}

/**
 * (api-types 0.201.0, crew 0.18.3) One repo's code map as the repo watcher keeps it current (`GET /repo-watch`).
 * `current` covers symbols, files and references for what is on disk now ({@link RepoWatchStatus.covers}), never
 * clusters. States: `starting` (not polled yet), `current`, `changed` (a change seen, re-indexing after a quiet
 * moment), `indexing`, `waiting-runs` ({@link waitingOn} hold the map at their base), `failed` ({@link error} +
 * {@link remedy}), `off` (turned off for this repo), `capped` (past {@link RepoWatchStatus.cap}).
 */
export interface RepoGraphWatch {
  repoId: string;
  state: 'starting' | 'current' | 'changed' | 'indexing' | 'waiting-runs' | 'failed' | 'off' | 'capped';
  /** The per-repo switch (`PUT /repos/:id/watch`). */
  enabled: boolean;
  /** When the repo watcher last indexed this checkout — unix MILLISECONDS, `null` = not yet (an onboarding run's own
   *  index is not counted here). */
  lastIndexedAt: number | null;
  /** The last poll — unix ms. */
  lastPolledAt: number | null;
  /** When the change being waited on was first seen — unix ms. */
  changedAt: number | null;
  waitingOn: RepoWatchHold[];
  error: string | null;
  remedy: string | null;
  /** (api-types 0.203.0, wicked-crew#1481) Present while `state` is `indexing`: when the re-index started (unix ms)
   *  and its budget, so a surface can show the elapsed time against it. `budget` is `null` when it could not be
   *  sized up front (the engine still bounds the index by it). */
  indexing?: { startedAt: number; budget: IndexBudgetInfo | null };
}

/** (api-types 0.201.0, crew 0.18.3) `GET /repo-watch`. */
export interface RepoWatchStatus {
  /** `false` when the daemon was started with `WICKED_CREW_REPO_WATCH=off` (`disabledBy: 'env'`). */
  enabled: boolean;
  disabledBy: 'env' | null;
  /** How many repositories are kept current at most. */
  cap: number;
  /** What "current" covers, in words a surface may show as-is. */
  covers: string;
  repos: RepoGraphWatch[];
}

/** (api-types 0.201.0) `PUT /repos/:id/watch`. */
export interface SetRepoWatchBody {
  enabled: boolean;
}

/** (api-types 0.201.0) `POST /repos/:id/graph/reindex`: queued, or not because runs hold the map. */
export interface RepoReindexResult {
  queued: boolean;
  waitingOn: RepoWatchHold[];
}

export interface ProjectGraphRefreshResult {
  /** crew#1476: removed labels pruned by rebuilding the database on refresh. */
  pruned?: string[];
  status: ProjectGraphStatus;
  /** Labels re-indexed this run. */
  indexed: string[];
  /** Labels skipped because the checkout is clean and its HEAD is already in the graph. */
  skipped: string[];
  /** Repos that failed to index, with the reason; the graph keeps whatever it already had. */
  failed: Array<{ repoId: string; label: string; error: string }>;
  /** Per-repo outcomes with the WHY (and any index stderr) attached — one row per member repo. */
  repos?: ProjectGraphRefreshRepo[];
  /** (api-types 0.202.0) The cross-repo link step that runs after the member indexes. */
  link?: ProjectGraphLinkRun;
}

/** One hit, always attributed: a cross-repo answer that does not say WHERE is not an answer. */
export interface ProjectGraphHit {
  /** crew#1555: hops from the target, 1 = direct; absent when estate omits it. */
  depth?: number;
  stale?: 'modified' | 'deleted';
  /** The repo's registry id. */
  repoId: string;
  /** The repo's estate label. */
  repo: string;
  /** estate SymbolId — carries the label, so it is unique across the project. */
  id: string;
  /**
   * The graph node's name, VERBATIM from estate. For a `kind: 'file'` node that name IS the
   * label-prefixed path (`wicked-vault/src/vault/vault.mjs`) — left as estate minted it, because
   * rewriting it would produce a name that resolves to nothing. Use `repo` + `file` to display it.
   */
  name: string;
  kind: string;
  /** REPO-RELATIVE path, label stripped — the same spelling `/repos/:id/graph` returns. */
  file: string;
  line: number;
  /**
   * (api-types 0.202.0) The `crossings[].id` this dependent was reached through, when it was. With
   * `via_crossing_omitted`, that crossing is past the listed cap (not in `crossings`).
   */
  via_crossing?: string;
  via_crossing_omitted?: boolean;
  /**
   * (crew#1714, wicked-estate >= 0.35.10) The edges from this row to the target or to rows exactly one ring
   * in (`depth - 1`): a ring view draws a true edge from them. At most 3, `via_omitted` counts the rest. An
   * edge to a row this answer left out (a removed member's) is dropped. ABSENT from an older estate.
   */
  via?: ProjectGraphVia[];
  via_omitted?: number;
}

/** crew#1714: one `via` edge. `id` is a row's `id` or the target's SymbolId; `kind` is estate's edge-kind
 *  wire form (`'calls'`, `'contains'`, … or `{ other: '<tag>' }`). */
export interface ProjectGraphVia {
  id: string;
  kind: string | { other: string };
}

/** Per-repo hit counts, so "which repo does this touch" is answerable without scanning hits. */
export interface ProjectGraphRepoCount {
  repoId: string;
  repo: string;
  count: number;
}

/** `GET /projects/:id/graph/blast-radius?name=` — dependents across every member repo. */
export interface ProjectBlastRadius {
  /** crew#1555: false means no symbol by that name. */
  resolved?: boolean;
  freshness?: ProjectBlastRadiusFreshness;
  /** crew#1476: current members' link coverage, when estate names this project. */
  coverage?: ProjectGraphMemberCoverage[];
  projectId: string;
  target: string;
  dependents: ProjectGraphHit[];
  byRepo: ProjectGraphRepoCount[];
  /**
   * References to the target that no resolver bound (ENGINE-CONTRACT §2.1). Repeat call-sites of
   * an already-bound relationship are NOT counted, so 0 is a legitimate value for a fully-resolved
   * hot symbol. When non-zero, an empty `dependents` still never means "safe".
   */
  unresolved: number;
  /** Labels actually covered by this answer. */
  reposSearched: string[];
  /** Member repos NOT covered — the answer is partial while this is non-empty. */
  missingRepos: string[];
  linkage: ProjectGraphLinkage;
  note: string;
  /**
   * Completeness causes from estate (wicked-estate#222, estate >= 0.18.0; api-types 0.91.0, crew#751),
   * ABSENT on an older estate. `depth_horizon_reached`: the depth horizon stopped the walk with
   * dependents beyond it; `node_cap_reached`: the node budget dropped reachable nodes;
   * `searched_depth`: the horizon that applied (re-ask with a larger one); `truncated_dependents`:
   * rows estate had but cut to fit its output budget. Any of them set ⇒ `dependents` is partial.
   */
  depth_horizon_reached?: boolean;
  node_cap_reached?: boolean;
  searched_depth?: number;
  truncated_dependents?: number;
  /**
   * (api-types 0.202.0, wicked-estate >= 0.34.0) The cross-repo package links this answer traversed,
   * shallowest first and capped by estate; `crossings_total` counts them all. Empty or absent ⇒
   * `linkage: 'co-located'`.
   */
  crossings?: ProjectGraphCrossing[];
  crossings_total?: number;
  /** (api-types 0.202.0) Some crossings this answer traversed are not listed (`crossings_total` counts them). */
  crossings_truncated?: boolean;
  /**
   * (api-types 0.202.0) The project's link generation predates the current indexes (a member was
   * re-indexed, removed, is mid-index, or the last link failed): the crossings are the previous
   * generation's. `link_stale_labels` names the members that moved. A refresh relinks. (crew#1714) THIS
   * project's state only, and stated on a co-located answer too: the crossing it lacks may be one the
   * stale links miss.
   */
  link_stale?: boolean;
  link_stale_labels?: string[];
}

/** crew#1555, crew#1556: merged freshness with member attribution and no host roots. */
export interface ProjectBlastRadiusFreshness extends Omit<BlastRadiusFreshness, 'roots' | 'stale_files'> {
  stale_files?: Array<{ repoId: string; repo: string; file: string; status: 'modified' | 'deleted' }>;
}

/** crew#1476, crew#1477: estate's per-member link coverage; omitted numbers are unknown. */
export interface ProjectGraphMemberCoverage {
  repoId: string;
  repo: string;
  links_in?: number;
  links_out?: number;
  incomplete?: boolean;
  package_imports?: number;
  manifests?: number;
  boundary_counts?: Record<string, number>;
}

/** crew#1476: one endpoint of a project path, attributed to a current member. */
export interface ProjectGraphPathEnd {
  repoId: string;
  repo: string;
  symbol: string;
  name: string;
  kind: string;
  file: string;
  /** estate's line_1based. */
  line: number;
}

export interface ProjectGraphPathHop {
  source: ProjectGraphPathEnd;
  target: ProjectGraphPathEnd;
  kind: string;
  confidence?: number;
}

/** crew#1476: `GET /projects/:id/graph/path?from=&to=&maxDepth=`. */
export interface ProjectGraphPath {
  projectId: string;
  from: string;
  to: string;
  found: boolean;
  resolved?: boolean;
  unresolved: 'from' | 'to' | null;
  hops: ProjectGraphPathHop[];
  depth_bounded: boolean;
  node_bounded: boolean;
  crossings?: ProjectGraphCrossing[];
  reposSearched: string[];
  missingRepos: string[];
  linkage: ProjectGraphLinkage;
  note: string;
  /** The route crossed a detached repository; refresh to rebuild without it. */
  excluded?: string;
  /** (crew#1714, wicked-estate >= 0.35.10) Current members' link coverage, when estate names this project. */
  coverage?: ProjectGraphMemberCoverage[];
  /** (crew#1714) As on {@link ProjectBlastRadius}: this project's links predate the current indexes, so a
   *  route through a member that moved may be missing. `link_stale_labels` names those members. A refresh relinks. */
  link_stale?: boolean;
  link_stale_labels?: string[];
}

/** crew#1477: an import estate could not prove is a member link; never an edge. */
export interface ProjectGraphPossible {
  repoId: string;
  repo: string;
  reason: string;
  package: string;
}

/** crew#1477: `GET /projects/:id/graph/boundaries`. */
export interface ProjectGraphBoundaries {
  projectId: string;
  linked: boolean;
  generation?: number;
  stale?: boolean;
  stale_labels?: string[];
  last_error?: string | null;
  members: ProjectGraphMemberCoverage[];
  possible: ProjectGraphPossible[];
  possible_total?: number;
  possible_truncated?: boolean;
  note: string;
}

/** `GET /projects/:id/graph/search?name=` — exact-name symbol resolution across member repos. */
export interface ProjectGraphSearch {
  projectId: string;
  query: string;
  matches: ProjectGraphHit[];
  byRepo: ProjectGraphRepoCount[];
  reposSearched: string[];
  missingRepos: string[];
  linkage: ProjectGraphLinkage;
  /**
   * Carries the co-location limit AND the matching rule: this is EXACT-NAME resolution, so an
   * empty `matches` means "no symbol by that exact name" and never "not in this project". A
   * partial or fuzzy name returns nothing even when the symbol exists.
   */
  note: string;
}

// ── Campaigns (DES-CAMPAIGN-001 / crew#342 slice 1 + TH-9) ───────────────────
// The engine's Campaign scheduler — a durable, crash-resumable, dependency-aware parallel DAG of
// governed Runs — exposed over `/api/v1/campaigns`. The GET routes return the ENGINE's persisted
// shapes verbatim (wicked-core `src/campaign.rs` serde: snake_case fields, snake_case enum
// tokens), same doctrine as `SessionView`: one producer of the wire shape, zero re-spelling in
// the daemon. The POST body (`LaunchCampaignBody`) is the daemon's own camelCase request contract
// — crew maps it onto the engine def, composing one Tool-executor workflow per deterministic
// scenario (spec FILE PATHS on the argv, never scenario bodies — the 1022-byte PTY prompt trap).

/** Per-node lifecycle status. Terminal = `completed` | `failed` | `blocked` | `cancelled`. */
export type CampaignNodeStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'awaiting_human'
  | 'ready_to_resume'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

/** Campaign lifecycle status — also the token `POST /campaigns/:id/resume` / `/cancel` resolve to. */
export type CampaignStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

/** When a dependency edge is satisfied: dep `completed` only, or any terminal outcome. */
export type CampaignEdgeCondition = 'on_success' | 'on_terminal';

/** How a node failure propagates (DES-CAMPAIGN-001 §5.2). */
export type CampaignFailurePolicy = 'fail_fast' | 'continue_independent' | 'human_gate_on_failure';

/**
 * What one campaign node runs — the engine's reusable Run specification (mirrors a launch minus
 * the session id, which the scheduler derives as `{campaign}:{node}:a{attempt}`). A node inherits
 * governance, worktree isolation, HITL gates, live output, and per-Run resume from the Run it is.
 */
export interface CampaignRunSpec {
  /** The free-text problem this node's Run decomposes — for a scenario node, a short human label
   *  (the scenario body lives in its spec FILE; it is never inlined here). */
  problem: string;
  /** The council roster (`AgenticCli` seats) convened for this node's Run. */
  clis: unknown[];
  entity_mode: EntityMode;
  /** The node's internal human-confirm gate policy (engine serde shape); absent = none. */
  human_confirm?: unknown;
  /** The registered repo the node's Run targets, if any (creates an isolated worktree). */
  repo_ref?: string | null;
  /** The registered `WorkflowDef` id this node's Run follows — for a deterministic scenario node,
   *  the per-node composed Tool workflow (`campaign-<campaign>-<node>`). */
  workflow_id?: string | null;
  /** (api-types 0.122.0; engine wire, QE acceptance) The node's own skip of a required QE acceptance, with its reason
   *  — labelled on the node's run, gates and delivery. Absent unless the def set it (crew's
   *  scenarios do not); refused beside `force_qe_acceptance` and on a workflow that does not
   *  require QE acceptance. With neither set, the daemon's `qeAcceptance: 'off'` applies. */
  skip_qe_acceptance_reason?: string;
  /** (api-types 0.122.0; engine wire, QE acceptance) The node's own force: QE acceptance is required whatever the
   *  run's score says. Absent = `false`. */
  force_qe_acceptance?: boolean;
}

/** A schedulable unit of the DAG — one node = one governed core Run. */
export interface CampaignNode {
  /** Stable node id, unique within the campaign (never contains `:` — it keys the run id). */
  node_id: string;
  run_spec: CampaignRunSpec;
}

/** A dependency edge `from -> to`: `to` becomes eligible once `from` satisfies `condition`. */
export interface CampaignEdge {
  from: string;
  to: string;
  condition: CampaignEdgeCondition;
}

/** The static campaign definition — validated at launch (cycle / empty / duplicate-edge /
 *  unknown-endpoint rejects) and persisted verbatim inside the live {@link Campaign}. */
export interface CampaignDef {
  id: string;
  name: string;
  nodes: CampaignNode[];
  edges: CampaignEdge[];
  policy: CampaignFailurePolicy;
  /** Global concurrency cap (>= 1) — a resource guard on parallel worktrees + CLI subprocesses. */
  max_concurrency: number;
}

/**
 * The live campaign instance (`GET /campaigns`, `GET /campaigns/:id`) — durable and
 * crash-resumable; the scheduler re-derives the ready set from these persisted statuses on
 * resume, never re-running a completed node.
 */
export interface Campaign {
  id: string;
  def_id: string;
  status: CampaignStatus;
  /** The full definition, embedded so a resume needs no second store. */
  def: CampaignDef;
  node_status: Record<string, CampaignNodeStatus>;
  /**
   * node_id -> live Run id, always `{campaign}:{node}:a{attempt}` (attempt-keyed, idempotent).
   *
   * These values ARE the engine session ids: a node's run is an ordinary governed run, so it is
   * served by `GET /runs` / `GET /runs/:id` under exactly this id, and every session-scoped
   * CoreEvent frame on `/ws` carries it as `session` (the `campaignNodeStarted` /
   * `campaignNodeAwaitingHuman` frames additionally spell it as `runId`). Live narration for a
   * campaign card is therefore a pure client-side correlation:
   * `frame.session === campaign.node_run_id[node]` — no extra wire, no per-node fetch
   * (wicked-studio#27).
   */
  node_run_id: Record<string, string>;
  /** node_id -> 0-based attempt counter (a `human_gate_on_failure` Retry bumps it). */
  node_attempt: Record<string, number>;
  /** Persisted amend text of an approved-but-unslotted per-node gate decision (crash-safe). */
  pending_decision_amend: Record<string, string | null>;
  /** `human_gate_on_failure` queue — failed nodes awaiting a Retry/Skip/Abort decision. */
  pending_failure_gates: string[];
  /** Whether a fail-fast (or Abort) tripped — finalization lands on `failed`. */
  fail_fast_tripped: boolean;
  /**
   * Per-node delivery (wicked-studio#27; api-types 0.19.0) — DAEMON-JOINED at DTO assembly on
   * `GET /campaigns` and `GET /campaigns/:id`, never engine-persisted: the exact same
   * `delivery`/`deliverUrl` derivation every run already carries on the runs wire
   * (`AgentSession.delivery`, crew#393/#311), keyed by node_id like {@link Campaign.node_status}.
   * A node appears here once its current-attempt run (`node_run_id[node]`) exists on the store —
   * a still-pending node has no entry. With `node_run_id` + `node_status`, this is everything a
   * "N of M delivered" rollup needs from ONE campaigns fetch — no per-node run fetch, and no
   * dependence on the runs list's archived-run filtering. ABSENT only from a pre-0.19 daemon.
   */
  node_delivery?: Record<string, CampaignNodeDelivery>;
  /**
   * Ad-hoc runs attached to this campaign at launch (`LaunchRunBody.campaignId`;
   * wicked-studio#27, api-types 0.19.0) — DAEMON-JOINED like {@link Campaign.node_delivery},
   * launch order. These are NOT DAG nodes: the campaign's scheduler and lifecycle ignore them;
   * each entry is an independent governed run that an operator filed onto this campaign's
   * surface. Absent from a pre-0.19 daemon; `[]` when none. Narration correlation is the same
   * as for nodes: each `runId` is the engine session id on `/ws` frames (`frame.session`).
   */
  attached_runs?: AttachedRunView[];
}

/**
 * One member's delivery snapshot on the campaigns surface (wicked-studio#27; api-types 0.19.0)
 * — the same tri-state + URL contract as `AgentSession.delivery`/`deliverUrl` (crew#393/#311),
 * derived by the same code at DTO assembly. `deliverUrl` present exactly when
 * `delivery === 'delivered'`.
 */
export interface CampaignNodeDelivery {
  delivery: 'delivered' | 'pushed' | 'stranded' | 'vacuous' | 'none';
  deliverUrl?: string;
  /** Present exactly when `delivery === 'pushed'` (api-types 0.69.0, N1). */
  deliverBranch?: string;
  /** Present exactly when `delivery === 'pushed'`; userinfo removed. */
  deliverRemote?: string;
}

/**
 * An ad-hoc run on the campaigns surface (wicked-studio#27; api-types 0.19.0) — a member of
 * `Campaign.attached_runs` or `RunGroup.runs`. `runId` is the engine session id: the run is
 * served in full by `GET /runs/:id`, and live `/ws` CoreEvent frames for it carry it as
 * `session`. `status`/`delivery`/`deliverUrl` are snapshots of the same fields the run wire
 * serves, so a rollup needs no second fetch.
 */
export interface AttachedRunView {
  runId: string;
  status: SessionStatus;
  delivery: 'delivered' | 'pushed' | 'stranded' | 'vacuous' | 'none';
  deliverUrl?: string;
  /** Present exactly when `delivery === 'pushed'` (api-types 0.69.0, N1). */
  deliverBranch?: string;
  /** Present exactly when `delivery === 'pushed'`; userinfo removed. */
  deliverRemote?: string;
}

/**
 * An ad-hoc label group (wicked-studio#27; api-types 0.19.0): the runs launched with the same
 * `LaunchRunBody.groupLabel`, in launch order. NOT an engine campaign — no DAG, no scheduler,
 * no status of its own (derive a rollup from the members); it exists the moment the first run
 * is launched under the label. Served beside the campaigns in `CampaignsListResponse.groups`.
 */
export interface RunGroup {
  label: string;
  runs: AttachedRunView[];
}

/**
 * `GET /campaigns` 200 body (api-types 0.19.0 — `groups` is ADDITIVE: a pre-0.19 daemon sends
 * only `campaigns`). One fetch answers the whole grouping surface: engine campaigns (each
 * carrying its own per-node rollup fields) plus the ad-hoc label groups.
 */
export interface CampaignsListResponse {
  campaigns: Campaign[];
  groups: RunGroup[];
  /** The registered test sets (wave 6, F-7R2-014; api-types 0.36.0 — ADDITIVE: a pre-0.36 daemon
   *  omits it). Newest first. See {@link TestSet}. */
  test_sets?: TestSet[];
}

/**
 * One scenario of `POST /campaigns` — the daemon maps each onto a {@link CampaignNode}.
 *
 * Exactly one of `tool` / `agent` per scenario:
 *  - `tool` (deterministic): the daemon composes a single-phase Tool-executor workflow running
 *    `cmd` verbatim (no council, no LLM). Every argv token must be a single line of ≤ 1022
 *    bytes — pass the scenario/spec as a FILE PATH argument, never inline its body. A body
 *    smuggled into the argv is rejected with a 400 naming the offending token.
 *  - `agent` (exploratory/authoring): a governed agent run over `problem` — same byte
 *    discipline, because the problem text reaches PTY workers as prompt material.
 */
export interface CampaignScenario {
  /** Node id, unique within the campaign (letters/digits/dots/hyphens/underscores; no `:`). */
  id: string;
  /** Short human label for the scoreboard; defaults to the id. NOT the scenario body. */
  title?: string;
  /** Ids of scenarios that must reach `depsCondition` before this one dispatches. */
  deps?: string[];
  /** Edge condition applied to every dep edge of this scenario (default `on_success`). */
  depsCondition?: CampaignEdgeCondition;
  /** Deterministic execution: argv run by the engine's Tool executor, file paths not bodies. */
  tool?: { cmd: string[] };
  /** Governed agent execution: the problem statement (short — reaches workers as a prompt). */
  agent?: { problem: string; workflow?: string };
  /** Registered repo this node runs within (isolated worktree). Omit for a repo-less node. */
  repoRef?: string;
}

/** `POST /campaigns` request body → 201 {@link LaunchCampaignResponse}. */
export interface LaunchCampaignBody {
  /** Campaign id (also the def id). Defaults to a generated `campaign-<uuid>`. */
  id?: string;
  name?: string;
  scenarios: CampaignScenario[];
  /** Failure propagation policy (default `continue_independent`). */
  policy?: CampaignFailurePolicy;
  /** Global concurrency cap, >= 1 (default 2). */
  maxConcurrency?: number;
  /** JSON array of `AgenticCli` seats for agent scenarios; defaults to the daemon roster. */
  clisJson?: string;
  /**
   * The multiscope wire (api-types 0.15.0), shared with `POST /testing/recon`: scope the launch
   * to a PROJECT — crew resolves the project's `crew.repo` members server-side. Unknown project
   * ⇒ 404; a project with zero repo members (and no `repoRefs` to fall back on) ⇒ 400 naming
   * the fix. Combined with `repoRefs` ⇒ the union. Because one campaign node runs against ONE
   * repo, every scenario that does not pin its own `repoRef` is FANNED — one node per resolved
   * repo, same campaign — and the 201 body carries the fanned nodes' run ids (`runIds`).
   * Omit both fields ⇒ the launch behaves exactly as before (backward compatible).
   */
  projectId?: string;
  /**
   * The multiscope wire (api-types 0.15.0): explicit codebase attachments — registered repo
   * refs (ids; a unique repo NAME also resolves), deduped, min 1 when present. A ref that does
   * not resolve fails the WHOLE launch with a 400 naming it — never a silently narrowed scope.
   */
  repoRefs?: string[];
}

/**
 * `POST /campaigns` 201 body. `runIds` is ADDITIVE (api-types 0.15.0): present exactly when
 * the launch used the multiscope fields (`projectId`/`repoRefs`), carrying the attempt-0 run
 * ids (`{campaign}:{node}:a0`) of the launch's nodes — repo-major over the fanned scenarios
 * (repos in resolved input order), then the scenarios that pinned their own `repoRef`.
 * Consumers treat `runIds.length >= 1` as the source of truth for what launched; a legacy
 * body keeps the legacy `{ campaignId }` answer.
 */
export interface LaunchCampaignResponse {
  campaignId: string;
  runIds?: string[];
}

/**
 * The 11 campaign frames of the `/ws` stream (wicked-core `event_to_json`, camelCase tags), as a
 * discriminated union for consumers that narrow on `type` — the TH-14 scoreboard renders node
 * status from exactly these. They also flow through the permissive {@link CoreEvent}; the daemon
 * relay is allowlist-free, so every frame below reaches `/ws` clients byte-for-byte.
 */
export type CampaignEvent =
  | { type: 'campaignLaunched'; campaign: string }
  | { type: 'campaignNodeReady'; campaign: string; node: string }
  | { type: 'campaignNodeStarted'; campaign: string; node: string; runId: string }
  | { type: 'campaignNodeAwaitingHuman'; campaign: string; node: string; runId: string; prompt: string }
  | { type: 'campaignNodeCompleted'; campaign: string; node: string }
  | { type: 'campaignNodeFailed'; campaign: string; node: string }
  | { type: 'campaignNodeBlocked'; campaign: string; node: string }
  | { type: 'campaignPaused'; campaign: string }
  | { type: 'campaignCompleted'; campaign: string }
  | { type: 'campaignFailed'; campaign: string }
  | { type: 'campaignCancelled'; campaign: string };

// ── Diagnostics (api-types 0.16.0) ──────────────────────────────────────────────

/**
 * Component versions of the running deployment (`GET /diagnostics`). The honesty rule of the
 * whole diagnostics surface: a version the daemon cannot determine is `null` — never guessed.
 */
export interface DiagnosticsComponents {
  /** The wicked-crew daemon's own package version (always known). */
  crew: string;
  /** The bundled studio SPA's version, read from the manifest the bundle ships
   *  (`testid-inventory.json` → `studioVersion`); `null` on a headless daemon or a bundle
   *  that predates the manifest. */
  studioBundle: string | null;
  /** The installed `wicked-core-ts` engine binding's version; `null` when unresolvable. */
  coreTs: string | null;
  /** Engine binary versions via `--version`, keyed by binary name (`wicked-core`,
   *  `wicked-estate`) — probed ONLY through paths crew already resolves (`WICKED_CORE_EXE`,
   *  bare PATH name); `null` per binary when unresolved or the probe fails. */
  engineBinaries: Record<string, string | null>;
}

/** Daemon process runtime facts (`GET /diagnostics`). */
export interface DiagnosticsDaemon {
  /** Milliseconds since this daemon process started. */
  uptimeMs: number;
  /** Epoch ms the process started (now − uptime). */
  startedAt: number;
  /** The actually-bound HTTP port (honours --port / CREW_PORT / port 0). */
  port: number;
}

/** One store file (or dir, sized as a content total) under the daemon's state home. Paths and
 *  sizes only — file contents never ride this wire. */
export interface DiagnosticsStoreFile {
  /** Filename relative to the state home (`core.db`, `core.db-wal`, `core.db.events`, …). */
  name: string;
  /** Absolute path. */
  path: string;
  /** File size, or the total of a directory's contents (the events dir). */
  bytes: number;
}

/** One captured error-level line from the daemon's own log ring (`GET /diagnostics`). */
export interface DiagnosticsRecentError {
  /** Epoch ms the line was logged. */
  ts: number;
  /** Which record produced it (`daemon` = the in-process pino error ring). */
  source: string;
  /** The logged message, length-bounded. */
  line: string;
}

/**
 * Per-CLI ACP health, folded from the durable run event logs
 * (`<state-home>/core.db.events/*.ndjson`, `acpSessionStarted` / `acpFallback` frames).
 * A CLI that never appears in the logs has no key — absence spells "no ACP traffic recorded",
 * and zero counts are never invented for it.
 */
export interface AcpCliDiagnostics {
  /** Count of `acpSessionStarted` events for this cliKey. */
  sessionsStarted: number;
  /** Count of `acpFallback` events (ACP unavailable/failed; run continued single-shot). */
  fallbacks: number;
  /** Fallback counts by `fallbackKind` (`session_died`, `auth_required`, `binary_unavailable`, and the
   *  two deliberate reroutes `governance_requires_wrapped` / `read_only_requires_wrapped` — see
   *  {@link AcpFallbackKind}). */
  fallbackKinds: Record<string, number>;
  /** Epoch ms of the newest `acpSessionStarted`, or `null` when none recorded. */
  lastStartedTs: number | null;
  /** Epoch ms of the newest `acpFallback`, or `null` when none recorded. */
  lastFallbackTs: number | null;
  /** (core#581) The seat's ACP version pin, probed now — present only for a pinned seat, which
   *  lists here even with no ACP events yet (zero counts). */
  versionPin?: SeatVersionPin;
}

/** The ACP fold of `GET /diagnostics` — keyed by `cliKey` (`claude`, `pi`, `codex`, …). */
export interface AcpDiagnostics {
  byCli: Record<string, AcpCliDiagnostics>;
}

/**
 * `GET /diagnostics` (api-types 0.16.0) — the daemon's read-only self-knowledge surface:
 * what is deployed, what it stores, what has gone wrong recently, and whether ACP is really
 * working across the CLIs. Every field is derived from records the daemon already owns;
 * anything it cannot answer is `null` / empty, never fabricated.
 */
/** (api-types 0.207.0, k8s runner, wicked-crew#1504) `GET /diagnostics.cluster`. */
export type DiagnosticsCluster =
  | {
      read: 'ok';
      configured: boolean;
      reachable: boolean;
      kind: string | null;
      context: string | null;
      controller: { ready: boolean; detail: string | null } | null;
      controllerVersion: string | null;
      gateway: 'serving' | 'starting' | 'stopped' | 'absent' | null;
      runNamespaces: number | null;
      pendingPods: number | null;
      detail: string | null;
    }
  | { read: 'timeout' | 'error'; detail: string };

export interface DiagnosticsResponse {
  components: DiagnosticsComponents;
  daemon: DiagnosticsDaemon;
  /** `core.db` + sidecars + the events dir (as a total), sorted by name, followed by one entry per
   *  repo code graph under the state home (`repo-graphs/<key>/estate.db`, key-sorted;
   *  wicked-core#406). */
  stores: DiagnosticsStoreFile[];
  /** Bounded tail of the daemon's own error-level log lines, newest first. */
  recentErrors: DiagnosticsRecentError[];
  acp: AcpDiagnostics;
  /** The skills seam's last outcome (api-types 0.28.0) — see `DiagnosticsSkills`. */
  skills: DiagnosticsSkills;
  /** Whether the engine's governance evidence is LANDING (api-types 0.31.0, crew#495) — see `DiagnosticsGovernance`. */
  governance: DiagnosticsGovernance;
  /** The state-home classification (additive; wicked-core#411 / wicked-crew#497) — see
   *  `DiagnosticsStateHome`. `null` on a daemon booted without the watch (some tests); ABSENT on a
   *  daemon before this field. */
  stateHome?: DiagnosticsStateHome | null;
  /** The studio chat recorder's per-CLI format compliance (api-types 0.84.0, DC-S4b); `null` without the chat host. */
  decisions?: DiagnosticsDecisions | null;
  /** (api-types 0.97.0, crew#742) Per-seat governance standing before any run. */
  seatGovernance?: DiagnosticsSeatGovernance;
  /** (api-types 0.97.0, crew#740) The memory store this daemon reads and writes. */
  memoryStore?: MemoryStoreInfo;
  /** (api-types 0.130.0, crew#1068) The wicked-vault CLI the engine records held team findings with
   *  — see `DiagnosticsVault`. `null` on a route set booted without an engine adapter; ABSENT on an
   *  older daemon. */
  vault?: DiagnosticsVault | null;
  /** (crew#1147) The engine's repo-checks floor cache usage (`Core.floorCacheUsage`): `path` is shown as
   *  `~/...`, never a home path; `repos` is largest first. The engine walks the cache, so the daemon
   *  caches this answer for 60 s. `{ error }` when the engine has no worker home; `null` on an addon
   *  without the static; ABSENT on an older daemon. */
  floorCache?: DiagnosticsFloorCache | null;
  /** (api-types 0.201.0, crew 0.18.3) The repo watcher: {@link RepoWatchStatus} plus its loop's numbers. `null` on a route set without it. */
  repoWatch?: (RepoWatchStatus & { queue: string[]; watched: number; perRepo: Array<Record<string, unknown>> }) | null;
  /** (api-types 0.203.0, wicked-crew#1481) Every project graph refresh since the daemon started: running (with its
   *  budget and the member being indexed) or idle, and its last failure. ABSENT on an older daemon. */
  projectGraphRefresh?: Array<{ projectId: string } & ProjectGraphRefreshState>;
  /** (api-types 0.207.0, k8s runner, wicked-crew#1504) The daemon's Kubernetes cluster as `wicked-core cluster status --json` reads it, or why
   *  it could not be read (`read: 'timeout' | 'error'`, `detail`). ABSENT before. */
  cluster?: DiagnosticsCluster;
}

/** `DiagnosticsResponse.floorCache` (crew#1147). Every `path` is `~/...`. */
export type DiagnosticsFloorCache =
  | {
      path: string;
      bytes: number;
      totalCapBytes: number;
      repoCapBytes: number;
      idleTtlSecs: number;
      repos: Array<{ name: string; bytes: number; leaves: number }>;
      logs: { path: string; bytes: number; capBytes: number };
    }
  | { error: string };

/**
 * (api-types 0.130.0, crew#1068) `DiagnosticsResponse.vault`: what the daemon exported to the engine
 * as `WICKED_VAULT_BIN` at boot. `shipped` = crew's own `wicked-vault` dependency's bin (an absolute
 * path); `operator` = the operator's own value, kept; `off` = the operator set it empty (the vault is
 * switched off on purpose); `unresolvable` = crew's bin could not be resolved, so nothing was
 * exported. `finding` is non-null exactly for `off` and `unresolvable` — the same entry
 * `GET /health.warnings[]` carries (`vault.off` / `vault.unresolvable`) — and names the remedy.
 */
export interface DiagnosticsVault {
  bin: string | null;
  source: 'shipped' | 'operator' | 'off' | 'unresolvable';
  finding: { kind: 'vault.off' | 'vault.unresolvable'; severity: 'warning'; message: string; remedy: string } | null;
}

/** `DiagnosticsResponse.seatGovernance` (crew#742). Paths are for the local operator. */
export interface DiagnosticsSeatGovernance {
  /** The engine's user registry overlay (`~/.config/wicked-council/clis.toml`) and whether it exists. */
  rosterFile: { path: string; present: boolean } | null;
  /** The OS launcher the repository boundary arms with on this host (`sandbox-exec` | `bwrap`),
   *  found on PATH; `null` = none, so floor seats resting on it run advisory. */
  hostBoundary: string | null;
  seats: DiagnosticsSeatGovernanceEntry[];
  /**
   * (api-types 0.133.0) Seat-role findings read from the overlay above — the same objects
   * `GET /health.warnings[]` carries. Today one kind: `seat.work_default`, one per CUSTOM seat the
   * overlay writes `enabled_for_council = false` with no `seat_eligible_for_work` key, which since
   * crew 0.15.2 (#916) is eligible for work by the engine default. Built-in seats never appear; an
   * explicit `seat_eligible_for_work` (true or false) silences it. ABSENT on an older daemon.
   */
  roleFindings?: HealthWarning[];
  /** Seats whose image cannot be built or obtained, also carried in `GET /health.warnings`. */
  imageFindings?: HealthWarning[];
}

export interface DiagnosticsSeatGovernanceEntry {
  cli: string;
  enabled_for_council: boolean;
  transport: 'acp' | 'wrapped';
  /** The seat record arms the OS sandbox itself (`acp.os_sandbox`). */
  os_sandbox: boolean;
  class: EngineGovernanceClass | null;
  /** `enforced` — admitted and (if pinned) verified; `claimed` — admitted, pin not yet probed;
   *  `unenforced` — no per-call gate holds the seat. */
  input_governance: 'enforced' | 'claimed' | 'unenforced';
  governance_mode: Record<GovernanceScopeKind, SeatGovernanceMode>;
}

/** (api-types 0.97.0, crew#740) The daemon's memory store: `explicit` (`WICKED_MEMORY_DB`),
 *  `state-home` (a non-default state home's own store), `global` (the operator-global one).
 *  `notice` is the isolation notice when this daemon's own store is empty and a global one exists. */
export interface MemoryStoreInfo {
  path: string;
  source: 'explicit' | 'state-home' | 'global';
  notice: string | null;
}

// ── Diagnostics — governance store + dead letters (api-types 0.31.0, crew#495 / F-022) ─────────
//
// The engine's emit seam writes every cross-product `wicked.*` event — conformance claims and
// decisions, phase transitions, the steering-rule lifecycle — onto the shared estate store named
// by `WICKED_ESTATE_DB`, or, when it cannot, spools the event to an NDJSON dead-letter outbox
// (`WICKED_APPS_EMIT_DEADLETTER`). `serve` now resolves that store (`--governance-db` /
// `WICKED_CREW_GOVERNANCE_DB` › an inherited `WICKED_ESTATE_DB` › `<core db>.governance/
// governance.db`) and keeps the outbox under the state home (`<core db>.governance/
// emit-outbox.ndjson`), never under HOME; this block is the read-only account of both.

/** Which rule chose the store: the flag, crew's env override, the engine's own inherited
 *  `WICKED_ESTATE_DB`, or the default sidecar of the core db. */
export type DiagnosticsGovernanceStoreSource = 'flag' | 'env-crew' | 'env-estate' | 'core-db-sidecar';

/** The store the engine's emit seam writes governance events to. */
export interface DiagnosticsGovernanceStore {
  /** The store as exported to the engine — an absolute SQLite path, or `:memory:`. The emit seam is SQLite-only,
   *  so a URL spec (`postgres://…`) is refused at boot and never appears here. */
  path: string;
  source: DiagnosticsGovernanceStoreSource;
}

/** EVENT records on the governance store. Counted through the engine binding; an engine without
 *  it answers `null` for both — never a fabricated 0. */
export interface DiagnosticsGovernanceRecords {
  /** Event records on the store right now (short-TTL), or `null` when the engine cannot count. */
  total: number | null;
  /** Records landed since this daemon's API came up (`total − baseline`; the baseline is taken when the routes
   *  register, after the engine has booted, so its boot-time emits are in the baseline), or `null` when either
   *  side is unknown. */
  sinceBoot: number | null;
}

/** The dead-letter outbox, folded (streamed, size-capped). */
export interface DiagnosticsGovernanceDeadletters {
  /** The outbox this daemon exports to the engine; `null` when no store was resolved (library boot). */
  path: string | null;
  /** Entries in the outbox — 0 is the good answer. A floor when `truncated`. */
  count: number;
  /** Entries per event type (`wicked.crew.governance.conformance_recorded`, …); overflow folds into `other`. */
  byType: Record<string, number>;
  /** Entries per reason bucket — the engine's reason text before its first `:` (`no shared store (WICKED_ESTATE_DB unset)`,
   *  `open shared store failed`, `store write failed`). */
  byReason: Record<string, number>;
  /** Entries carrying the engine's `ts` (epoch ms; written by wicked-core builds that stamp spooled records). */
  timestamped: number;
  /** Entries without a timestamp (a pre-stamp engine, or an unparseable line) — counted, never given an invented time. */
  untimestamped: number;
  /** Epoch ms of the oldest / newest timestamped entry, or `null` when none carries one. */
  oldestTs: number | null;
  newestTs: number | null;
  /** `true` when the fold stopped at its byte cap — `count` is then a floor. */
  truncated: boolean;
  /** The pre-fix outbox under HOME (`~/.something-wicked/wicked-apps/emit-outbox.ndjson`) when it exists and is
   *  non-empty — events earlier daemons on this host spooled there; `null` otherwise. Reported, never written.
   *  `scope` (api-types 0.35.0, F-2R2-006): `own` = this daemon runs in that HOME's default state home, so the
   *  file is its own earlier versions' outbox (the finding is a warning with the replay recipe); `host` = this
   *  daemon's state home is isolated, so the file — shared by every daemon on the host — cannot be attributed
   *  to it (an `info` finding with a read-only `--dry-run` inspect recipe and no replay). REQUIRED, deliberately:
   *  the daemon always attributes the file it reports, so a `legacyOutbox` object without `scope` never leaves a
   *  daemon shipping this contract; a skin that talks to an OLDER daemon must treat the whole `legacyOutbox`
   *  object as best-effort (it predates the attribution), not the field alone. */
  legacyOutbox: { path: string; bytes: number; scope: 'own' | 'host' } | null;
}

/** One governance finding. `governance.store` (error) = no store resolved, every emit dead-letters;
 *  `governance.deadletter` (error) = the outbox holds entries; `governance.legacy-outbox` = the pre-fix
 *  HOME outbox exists — `warning` with the replay command when it is this daemon's own, `info` with none
 *  when it is shared across the host's daemons and not this one's (api-types 0.35.0). */
export interface DiagnosticsGovernanceFinding {
  kind: 'governance.store' | 'governance.deadletter' | 'governance.legacy-outbox';
  severity: 'info' | 'warning' | 'error';
  message: string;
}

/** `GET /diagnostics` → `governance` (api-types 0.31.0). */
export interface DiagnosticsGovernance {
  store: DiagnosticsGovernanceStore | null;
  records: DiagnosticsGovernanceRecords;
  deadletters: DiagnosticsGovernanceDeadletters;
  findings: DiagnosticsGovernanceFinding[];
}

/** `POST /governance/deadletters/replay` body (api-types 0.51.0): replay THIS daemon's dead-letter
 *  outbox into its own governance store. `dryRun: true` folds the outbox and moves nothing. */
export interface GovernanceReplayBody {
  dryRun?: boolean;
}

/** `POST /governance/deadletters/replay` answer (api-types 0.51.0) — the `governance replay` CLI's
 *  outcome. A dry run carries `fold` (what the outbox holds) and `blocker`: why a real replay could
 *  not run on this daemon (in-memory store, an engine without the binding), `null` when it can. A
 *  real replay reports what landed (`replayed`), what an earlier replay had already landed
 *  (`alreadyPresent`, `null` on an engine that does not say) and what did not (`failed` — those
 *  entries are back on the live outbox and stay dead letters). 409: no governance store / a replay
 *  already running / a blocker; 501: the engine cannot replay. */
export interface GovernanceReplayOutcome {
  outbox: string;
  store: { path: string; source: DiagnosticsGovernanceStoreSource };
  /** Where a real replay archived the drained outbox; `null` on a dry run. */
  archive: string | null;
  read: number;
  replayed: number;
  alreadyPresent: number | null;
  failed: number;
  dryRun: boolean;
  /** The caveat the CLI prints, or `null`: on a dry run, that the outbox's untimestamped (pre-stamp) entries
   *  cannot be ordered by a replay — they land in file order, and byte-identical unstamped lines share one
   *  replay id (crew#829; `null` when every entry is stamped); on a real replay, the same-event conflation
   *  caveat when entries were `alreadyPresent` and the outbox held unstamped lines. */
  note: string | null;
  /** Dry run only: the outbox fold (the `/diagnostics` dead-letter block minus the legacy pointer). */
  fold?: Omit<DiagnosticsGovernanceDeadletters, 'legacyOutbox'>;
  blocker: string | null;
}

/** The skills seam's state as `GET /diagnostics` reports it (skills keystone, api-types 0.28.0).
 *  `publishing` (api-types 0.138.0, crew#1145): the daemon is serving while its boot ladder verifies
 *  or publishes the snapshot in the background; launches wait for it, and it ends in another state. */
export type DiagnosticsSkillsState = 'published' | 'fallback' | 'blocked' | 'config-error' | 'disabled' | 'publishing';

/** One finding the skills degradation ladder produced (design v3 §3). */
export interface DiagnosticsSkillsFinding {
  /** `skills.fallback` = no wicked-garden installed (engine input left unset / restored to the boot
   *  value — the engine resolves the live cache itself); `skills.blocked` = the first publish is
   *  blocked (engine input points at a non-existent refusal path — launches fail loudly until the
   *  catalog is fixed); `skills.config` = the configured root is corrupt/unusable (same refusal;
   *  `error`), or — as a `warning` on the `published` state — the root lies OUTSIDE the daemon
   *  state home, so core's fence cross-check (`WICKED_CREW_STATE_HOME`) refuses every launch;
   *  `skills.source` (`warning`, api-types 0.29.0, design v3.6) = the CURRENT baseline was seeded
   *  from the installer-managed copy (`SkillSourceKind` `installer-copy`) — the daemon works, but
   *  that copy receives no marketplace updates until the plugin is registered with Claude Code; it
   *  persists (alongside the ladder's own finding, if any) until a refresh from the marketplace
   *  cache re-records the baseline's provenance (byte-identical or not); `skills.manifest`
   *  (`error`, api-types 0.29.0) = `manifest.json` could not be read when diagnostics were taken
   *  (corrupt, unreadable, or the root no longer the one the store bound) — reported as
   *  `config-error` with the cause instead of the stale boot outcome; the exported engine input is
   *  unchanged until the daemon restarts; `skills.stale-rules` (`warning`, api-types 0.36.0, F-083 /
   *  crew#535) = the CURRENT generation was published under OTHER portability rules than the daemon
   *  now runs — accepted (the snapshot is never rewritten; the runtime stays `published`), the rows
   *  that now derive differently are named (`SkillsManifestResponse.current.drift`), and a publish
   *  records the running rules and clears it; `skills.base-skill` (crew#554 / wicked-core#468) =
   *  the configured BASE skill (`SystemSettings.baseSkillRef`) is not in the current generation —
   *  a `warning` under `baseSkillPolicy: 'warn'` (runs proceed without the discipline directive),
   *  an `error` under `'require'` (the engine refuses every launch at intake); cleared by a publish
   *  that hands it. Also carried as `DiagnosticsSkills.baseSkill.finding`; `skills.phase-skill`
   *  (`warning`, crew#661) = a subsystem's phases declare a skill the published snapshot did not hold
   *  when it armed, so they run without it — one per `DiagnosticsSkills.phaseSkillGaps` entry (none
   *  since crew#935);
   *  `skills.garden` (`error`, api-types 0.78.0, crew#753) = the installed wicked-garden is older
   *  than the daemon requires (`GardenRequiredBody.required`), so it is not used: found at seed,
   *  the runtime is `config-error` and the engine is handed a refusal path. Rides
   *  `/health.warnings` too; launches and onboarding answer 422
   *  `garden_required` until a newer garden is installed and published; `skills.publish-warning`
   *  (`warning`, api-types 0.96.0, F-E2E-002) = one per WARNING the publish of the CURRENT
   *  generation landed with (a reference the skill's author owns that names nothing in the
   *  snapshot — published as found); `message` names the publish finding's kind, `file:line` and
   *  evidence. Reported while that generation is current, from the publish that found them until the
   *  daemon restarts (a restart re-verifies `current` without re-scanning it);
   *  `skills.installed-ahead` (`warning`, crew#874) = the installed wicked-garden's content hash is
   *  not the baseline the published generation was built from — runs use the published (older)
   *  skills; `message` names both versions and the remedy (refresh-baseline, then publish). A
   *  daemon boot refreshes and publishes on its own when nothing in the catalog is user-edited
   *  (`WICKED_CREW_SKILLS_AUTO_REFRESH=0` turns that off); `skills.publishing` (`info`, api-types 0.144.0, crew#1149) =
   *  the boot ladder is still publishing (state `publishing`): the only finding then, in place of a
   *  `skills.base-skill` error — launches wait until it lands. */
  kind:
    | 'skills.fallback'
    | 'skills.blocked'
    | 'skills.config'
    | 'skills.source'
    | 'skills.manifest'
    | 'skills.stale-rules'
    | 'skills.base-skill'
    | 'skills.phase-skill'
    | 'skills.garden'
    | 'skills.publish-warning'
    | 'skills.installed-ahead'
    | 'skills.publishing';
  severity: 'info' | 'warning' | 'error';
  message: string;
}

/**
 * The 422 `POST /runs`, `POST /repos` and `POST /repos/:id/onboard` answer while the installed
 * wicked-garden is older than the daemon requires (api-types 0.78.0, crew#753). `error` names the
 * version found, where, the version required and the install command. Nothing was launched or
 * registered. A daemon with NO garden answers the base skill's 422 `base_skill_refused` instead.
 */
export interface GardenRequiredBody {
  code: 'garden_required';
  error: string;
  /** The minimum wicked-garden version, e.g. `"12.40.0"`. */
  required: string;
}

/**
 * `GET /diagnostics` → `skills`: whether the engine is being handed a verified snapshot, and if not,
 * why — the one read-only answer to "why do launches refuse the skills snapshot". `disabled` is a
 * daemon booted without the seam (the manifest collector, some tests).
 */
export interface DiagnosticsSkills {
  state: DiagnosticsSkillsState;
  /** The resolved skills root on the daemon host; `null` when `disabled`. */
  root: string | null;
  /** The VERIFIED published snapshot (`current` realpath-contained, `snapshot.json` + content hash
   *  checked), or `null`. `path` is the absolute REAL path of `snapshots/<gen>`. */
  current: { gen: number; path: string } | null;
  /** What `WICKED_SKILLS_SNAPSHOT` — the engine's ONE skills input (v3.1 §2, v3.4 §2;
   *  `WICKED_SKILLS_CURRENT` is never set, `WICKED_CREW_STATE_HOME` is not exported) — is exported as
   *  right now: the real snapshot path, a `<root>/refused/…` refusal path, `""` when the process
   *  booted with an explicitly EMPTY value (preserved — a configuration error core refuses, state
   *  `config-error`; design v3.5 §4), or `null` = unset. */
  engineInput: string | null;
  /** DIAGNOSTICS-ONLY: the canonical realpath of the daemon state home, reported for humans. It is
   *  NOT an engine input — `WICKED_CREW_STATE_HOME` is retired (v3.4 §2): core reads only
   *  `WICKED_SKILLS_SNAPSHOT` and derives the state home from its `<state home>/skills/snapshots/<gen>`
   *  layout. `null` only when `disabled`. */
  stateHome: string | null;
  findings: DiagnosticsSkillsFinding[];
  /** The BASE skill posture (crew#554) — the System page's "discipline skill" row beside the skills
   *  generation; its `finding` (when the generation lacks the skill) also rides `findings`. `null`
   *  when the setting is off or the seam is `disabled`. A daemon before this field omits the key
   *  (read it as `null`). */
  baseSkill: BaseSkillPosture | null;
  /** Subsystems whose phases run WITHOUT a skill their workflow declares (crew#661; additive) — one
   *  entry per subsystem, judged when that seam ARMED (the decision holds until the daemon restarts).
   *  Each entry also rides `findings` as a `skills.phase-skill` warning. `[]` when every armed seam
   *  holds its skill; ABSENT on a daemon before this field (read it as unknown, not as `[]`). Always
   *  `[]` from a daemon carrying crew#935: the interactive seams launch wicked-core's presets, which
   *  always run their skill (a snapshot without it fails the run), so no seam arms without it. */
  phaseSkillGaps?: DiagnosticsPhaseSkillGap[];
}

/**
 * One subsystem whose phases declare a skill the published snapshot did not hold when the subsystem
 * armed (crew#661) — today the interactive seams' `wicked-garden-draft` quality floor. The phases
 * run DEGRADED (no `skill_ref`, no quality floor) and every run launched on it says so in
 * `AgentSession.skill_gaps`; the engine would refuse a `skill_ref` its snapshot lacks, so the seam
 * cannot simply stamp it.
 */
export interface DiagnosticsPhaseSkillGap {
  /** The subsystem (`interactive-draft` / `interactive-edit` / `interactive-chat`). */
  subsystem: string;
  /** The workflow id the subsystem launches. */
  workflow: string;
  /** The agent phases that declare the skill and run without it. */
  phases: string[];
  /** The declared skill (`wicked-garden-draft`). */
  skill: string;
  /** The published skills generation judged at arm time, or `null` when none was published. */
  gen: number | null;
  /** Epoch ms of the arm-time judgement. */
  armedAt: number;
  /** The fix: republish the skills snapshot from a wicked-garden that carries the skill, then restart. */
  remedy: string;
}

/** A skill gap a run LAUNCHED with (`AgentSession.skill_gaps[]`, crew#661) — the arm-time gap without its timestamp. */
export type RunSkillGap = Omit<DiagnosticsPhaseSkillGap, 'armedAt'>;

/**
 * The BASE skill in force for the next launch (crew#554 — the launcher half of wicked-core#468).
 * The engine leads EVERY agent unit's prompt with one role-keyed directive naming this skill and
 * the unit's `§<role>` section; a launch whose handed snapshot lacks it is refused at intake. The
 * daemon judges the setting against the CURRENT published generation and exports
 * `WICKED_BASE_SKILL_REF` per `policy` (see `SystemSettings.baseSkillPolicy`). Carried by
 * `GET /health.baseSkill`, `GET /diagnostics.skills.baseSkill`, `POST /skills/publish` and
 * `POST /skills/refresh-baseline` results, and the 422 `base_skill_refused` launch body.
 */
export interface BaseSkillPosture {
  /** The frontmatter name (`wicked-garden-governed-worker` by default). */
  name: string;
  policy: 'warn' | 'require';
  /** The published generation the engine is handed holds the skill — the intake admission passes. */
  present: boolean;
  /** The editor catalog holds the skill enabled — the NEXT publish hands it. */
  inCatalog: boolean;
  /** The generation judged (`current`), or `null` when nothing is published. */
  gen: number | null;
  /** What `WICKED_BASE_SKILL_REF` is exported as right now: the name, or `null` = unset (runs proceed without a base skill). */
  engineInput: string | null;
  /** The `skills.base-skill` finding when the generation lacks the skill (`warning` under `warn`, `error` under `require`); `null` when it holds it. */
  finding: DiagnosticsSkillsFinding | null;
}

/**
 * `POST /runs` **422** (crew#554): the engine refused the launch AT INTAKE because the handed skills
 * snapshot lacks the run's base skill (`SkillsError::BaseSkillRefused` — `baseSkillPolicy:
 * 'require'`, or a workflow def's own `base_skill_ref`). Nothing was planned or persisted; no run
 * id exists. `error` is the engine's message naming the skill; `baseSkill` is the daemon's posture
 * at refusal time; `remedy` names the fix (publish a generation holding it, or relax the policy).
 */
export interface BaseSkillRefusedResponse {
  code: 'base_skill_refused';
  error: string;
  baseSkill: BaseSkillPosture | null;
  remedy: string;
}

// ── Diagnostics — the state-home classification (additive; wicked-core#411 / wicked-crew#497) ───
//
// The worker Read fence over the daemon state home is an EXPLICIT registry (design v3.1 §1): an
// entry it does not classify refuses the launch by name, fail closed. Right — but it used to fire
// at the run's FIRST WORKER, after a planning council and the intake gate, labelled "triage judge
// errored", while the daemon booted green (F-RC1-011, F-RC2-020, F-032/F-033). Now the daemon
// surveys the state home at boot and on every read of this block, logs one error line per entry
// (`recentErrors`), warns on `GET /health`, and answers `POST /runs` 409 `state_home_unregistered`
// while a handed snapshot derives a state home with such an entry; the engine refuses at intake.

/** One entry the state-home registry cannot classify. */
export interface DiagnosticsStateHomeEntry {
  /** The entry's name as listed. */
  name: string;
  /** Its absolute path on the daemon host. */
  path: string;
  /** `state-home` — a top-level entry; `skills-root` — a child of `<state home>/skills` that is
   *  neither the read slot (`snapshots`) nor a registered denied child. */
  level: 'state-home' | 'skills-root';
}

/** One finding of the state-home survey — the same text `GET /health.warnings[]` carries. */
export interface DiagnosticsStateHomeFinding {
  kind: 'state-home.unregistered';
  severity: 'error';
  message: string;
}

/**
 * `GET /diagnostics` → `stateHome`: which state home the worker Read fence classifies, every entry
 * it cannot classify there, who classified, and whether that refuses launches. Honest throughout:
 * a field the daemon cannot answer is `null`, never invented.
 */
export interface DiagnosticsStateHome {
  /** The state home surveyed, or `null` when neither input yields one. */
  stateHome: string | null;
  /** `snapshot` — derived from the handed `WICKED_SKILLS_SNAPSHOT` by its
   *  `<state home>/skills/snapshots/<gen>` shape (the directory the fence classifies); `db` — the
   *  core db's parent, surveyed for information when no snapshot is handed. */
  derivedFrom: 'snapshot' | 'db' | null;
  /** Who classified: the engine (`Core.preflightStateHome`, the fence's own code), crew's registry
   *  copy on an addon without it, or nobody (`unavailable`: no db path and no snapshot). */
  source: 'engine' | 'crew' | 'unavailable';
  unregistered: DiagnosticsStateHomeEntry[];
  /** `true` exactly when a HANDED snapshot derives a state home with unregistered entries — the
   *  condition the engine refuses every launch on, and what `POST /runs` answers 409 for. */
  refusesLaunches: boolean;
  findings: DiagnosticsStateHomeFinding[];
  /** What to do, in operator terms — the same text the 409 body and every finding end with. */
  remedy: string;
  /** Why the survey could not run (an unresolvable snapshot, an unlistable directory), or `null`. */
  error: string | null;
  /** When this survey was taken (unix ms). */
  checkedAt: number;
}

/**
 * The `POST /runs` **409** body while the state home refuses launches (`code:
 * 'state_home_unregistered'`): the configuration error as fields — every entry and the remedy —
 * so a composer can show the blocker instead of a bare string.
 */
export interface StateHomeBlockerBody {
  error: string;
  code: 'state_home_unregistered';
  stateHome: string | null;
  unregistered: DiagnosticsStateHomeEntry[];
  remedy: string;
}

/**
 * The `POST /runs` **409** body when the engine refuses the launch at intake because the roster has
 * NO eligible seat (`code: 'no_eligible_seat'`; wicked-core#461's typed `NoEligibleSeat`, crew#556):
 * the plan needs a seat and every configured seat was benched by the launcher — signed out, out of
 * quota, not installed (crew's `council_eligible: false` → the engine's `health.usable: false`).
 * Nothing was persisted, nothing reached the wire. A 409, not a 400: the body is well-formed and the
 * same request succeeds once a seat is signed in — the conflict is with the roster's current
 * standing (the `state_home_unregistered` rule), and not a 5xx: the engine is healthy and said no.
 */
export interface NoEligibleSeatBody {
  /** The engine's own text: `no eligible seat for <run>: <benched> — sign a seat in, or add one, …`. */
  error: string;
  code: 'no_eligible_seat';
  /** The refused run id (never persisted). */
  runId: string;
  /** The bench, seat by seat with its cause — `"2 of 2 seats benched: codex (signed out — launcher),
   *  copilot (quota exhausted — launcher)"` — the engine's `benched_summary`, verbatim. */
  benched: string;
  /** What to do, in operator terms. */
  remedy: string;
}

// ── System snapshot — the Nerve Center (api-types 0.136.0, DES-SYSTEM-VIEW) ────────────────────
//
// `GET /api/v1/system`: ONE derived, read-only snapshot answering "is anything stopping work, why,
// and what fixes it?" — the CLIs, the unfinished runs, the infrastructure and the governance
// instruments, plus `attention[]`, the union of every item that needs a look. Every infra row is a
// real probe run for THIS request under a bounded timeout (a probe that did not answer reads
// `unknown` with its timeout, never `ok`); liveness is computed from evidence; a number the daemon
// cannot count is `null` (or the field is absent where the doc says so), never a fabricated 0. The
// whole snapshot answers within a fixed overall bound (`budgetMs`) even when probes hang.
// `GET /health.capabilities.system === true` advertises the route. `/diagnostics` stays the raw dump;
// each of its blocks is reachable from here (see each row's `details`).

/** One state for every infra row and governance card. `off`: the component is not part of this
 *  deployment right now (the container gateway on the host floor, an interactive bridge nothing has
 *  started yet) — not a problem and never in `attention[]`. */
export type SystemState = 'ok' | 'degraded' | 'down' | 'unknown' | 'off';

/** The Nerve Center light: `red` when work is blocked, `yellow` when something needs a look but
 *  work still flows, `green` when `attention[]` is empty. Derived from `attention[]` only.
 *  (api-types 0.140.0, `capabilities.attentionRanked`) `green` ONLY when `attention[]` AND
 *  `unresolved[]` are both empty: unresolved work alone reads `yellow`. */
export type SystemLevel = 'green' | 'yellow' | 'red';

/** The existing action an attention item or row offers (the snapshot itself is read-only):
 *  `sign_in` — the CLI's sign-in (`POST /seats/:cli/login…` / the Agents page); `recheck` — read
 *  the snapshot again (every probe runs fresh per read); `open_gate` — the run's open gate;
 *  `open_run` — the run. (0.162.0) `rebuild_seat_images` — `POST /system/seat-images/rebuild`
 *  (the `seat_images` row: missing or unheld seat images); a skin that does not know a kind shows
 *  the item without its button. */
export type SystemActionKind = 'sign_in' | 'recheck' | 'open_gate' | 'open_run' | 'rebuild_seat_images';

/** (0.162.0) `POST /api/v1/system/seat-images/rebuild` (a person only: 403 `{ error }` for an agent
 *  or plugin bearer) → 202 once the engine process started; 409 while a rebuild runs; 503 on the
 *  host floor, when crew cannot reach or start the engine binary, when the engine's seat image
 *  status does not answer, when the roster cannot be read, or when no roster seat has an engine seat
 *  image (`started: false` with why). A running rebuild is 409 before anything else is asked. The rebuild runs `wicked-core seat-image build <roster seats>` in the background (minutes;
 *  it also holds an operator's own image); its progress reads on the `seat_images` row
 *  (`details.rebuild`). */
export interface RebuildSeatImagesResponse {
  started: boolean;
  /** Why it did not start; absent when it did. */
  reason?: string;
  rebuild: {
    running: boolean;
    startedAt: string;
    finishedAt: string | null;
    rc: number | null;
    tail: string[];
    /** The last output line that reads as a failure; `null` when none. */
    error: string | null;
    clis: string[];
  } | null;
}

/** Where an item points. A skin maps it to its own route; crew never spells a studio URL. */
export type SystemTarget =
  | { kind: 'infra'; key: SystemInfraKey }
  | { kind: 'cli'; cli: string }
  | { kind: 'run'; runId: string; gateOrd?: number; interactionId?: string }
  | { kind: 'governance'; key: SystemGovernanceKey };

export interface SystemAction {
  kind: SystemActionKind;
  /** The button's words ("Sign in", "Re-check", "Open the gate", "Open the run"). */
  label: string;
}

/** `GET /api/v1/system`. */
export interface SystemSnapshot {
  /** ISO-8601 of when this snapshot was assembled (the probes ran just before it). */
  checkedAt: string;
  /** The overall bound the daemon held this answer to, in ms. */
  budgetMs: number;
  /** How long assembling it took, in ms. */
  tookMs: number;
  /** `red` iff some attention item is `red`, else `yellow` iff any item, else `green`. (api-types
   *  0.140.0, `capabilities.attentionRanked`) `yellow` also when `unresolved[]` is not empty: `green`
   *  only when both are empty. */
  level: SystemLevel;
  /** Every item that needs a look, worst first (red before yellow, then by how many runs it
   *  blocks, then infra › cli › run › governance). Empty when all is clear.
   *
   *  (api-types 0.140.0, `capabilities.attentionRanked`) The ONE "needs you" list: each item is one
   *  root cause holding work up right now, either because work cannot move until a person acts
   *  (`kind: 'prevents'`) or because the system itself slows it (`kind: 'slows'`). One cause that
   *  holds several runs is ONE item naming them in `blockedRunIds`. Superseded runs, answered asks,
   *  failed runs older than 7 days, benches with an alternative and pending proposals are not in it
   *  (the first three move to `unresolved[]`; proposals are `toReview`). Sorted by runs held, then
   *  prevents before slows, then a component (infra, or no seat at all) before one run's own cause,
   *  then the longest wait, then the units left. Its length is the number. A person's snooze in force
   *  (`/desk/snoozes`, keyed by {@link SystemAttentionItem.snooze}) takes an item out of it into `snoozed`. */
  attention: SystemAttentionItem[];
  /**
   * (api-types 0.232.0, studio#1416) The items a person snoozed, still held back: the snooze's end is ahead and the
   * item is no worse than when it was snoozed (its `snooze.rank` at most the `severity` stored; a snooze stored with no
   * severity holds nothing back). Not in `attention[]` and not
   * in `level`. Its length is the "N snoozed" number. Soonest end first. ABSENT on an older daemon.
   */
  snoozed?: SystemSnoozedItem[];
  /**
   * (api-types 0.140.0) Work nobody has resolved: failed runs not retried and not archived,
   * superseded runs still open, asks parked at their turn gate past a day. Each carries what it cost
   * and how to resolve it (retry, archive with a reason, or close as superseded). Never counted in
   * `attention[]`, never dropped by age. ABSENT on an older daemon.
   */
  unresolved?: SystemUnresolvedItem[];
  /** (api-types 0.140.0) `unresolved[]`'s summed cost: `costUsd` is `null` when no item's cost is
   *  known; `costKnown` says how many items carried one. ABSENT on an older daemon. */
  unresolvedSpend?: { costUsd: number | null; tokens: { input: number; output: number } | null; costKnown: number };
  /** (api-types 0.140.0) Pending proposals waiting on review: shown as "N to review", never in the
   *  "needs you" number (no run waits on them). `null` when the queue did not answer in time. ABSENT
   *  on an older daemon. */
  toReview?: number | null;
  /** One entry per CLI on the roster, in roster order. */
  clis: SystemCli[];
  /** Every unfinished run (not completed / cancelled / failed), worst first:
   *  waiting_on_you › held › stalled › quiet › working, then oldest evidence first. */
  runs: SystemRun[];
  infra: SystemInfraRow[];
  governance: SystemGovernanceCard[];
}

export interface SystemAttentionItem {
  /** Stable across reads while the same thing is wrong (`infra:gateway`, `cli:copilot`,
   *  `run:<id>`, `judge:<runId>`, `governance:dead_letters`). */
  id: string;
  severity: 'red' | 'yellow';
  source: 'infra' | 'cli' | 'run' | 'governance';
  /** The one-line headline ("gateway down", "copilot benched (quota)", "run 9b43ee44 stalled"). */
  title: string;
  /** Why, in plain words. */
  reason: string;
  /** What fixes it, in plain words. */
  remedy: string;
  /** How many unfinished runs it blocks (0 when it blocks none directly). */
  blocks: number;
  target: SystemTarget;
  /** The one existing action that helps, or `null`. */
  action: SystemAction | null;
  /** (api-types 0.140.0) `prevents`: work cannot move until someone acts; `slows`: the system
   *  slows it (host load). ABSENT on an older daemon. */
  kind?: 'prevents' | 'slows';
  /** (api-types 0.140.0) The runs this one cause holds (`blocks` is its length). For a `slows`
   *  item, the runs whose next step it slows. ABSENT on an older daemon. */
  blockedRunIds?: string[];
  /** (api-types 0.140.0) ISO-8601 of the oldest open gate among the held runs (the gate's
   *  arrival, never the run's launch); a failed run's end; `null` when unknown. ABSENT on an older
   *  daemon. */
  waitedSince?: string | null;
  /** (api-types 0.140.0) Units not yet done across the held runs. ABSENT on an older daemon. */
  unitsLeft?: number;
  /** (api-types 0.232.0, studio#1416) Present when a person may snooze this item: one run's own open gate or question
   *  (`id` `run:<runId>`, the target naming its interaction), the one cause whose occurrence crew can name. `key` names
   *  this occurrence, `attention:<id>@<interactionId>@<waitedSince>`: the engine keeps an unkeyed gate's interaction id
   *  when the run pauses at the same gate again, and `waitedSince` is that opening's own time, so a gate asked again is
   *  a new key. `PUT /desk/snoozes/:key {until, severity: rank}` snoozes it. `rank` is how bad it is now, higher is
   *  worse: an item whose rank goes above the stored one comes back. ABSENT otherwise (a component of the system is
   *  never hidden; a failed run or an item gathering several runs has no occurrence crew can name) and on an older
   *  daemon. */
  snooze?: SystemAttentionSnooze;
}

/** (api-types 0.232.0) How to snooze one attention item: see {@link SystemAttentionItem.snooze}. */
export interface SystemAttentionSnooze {
  key: string;
  /** A whole number, 100 to 299: `(red ? 200 : 100) + min(blocks, 99)` (blocks below 0 count as 0). */
  rank: number;
}

/** (api-types 0.232.0) An attention item held back by a snooze, with the snooze's end (ISO-8601). */
export interface SystemSnoozedItem extends SystemAttentionItem {
  until: string;
}

/** (api-types 0.140.0) Why a run is in `unresolved[]`. `failed`: it failed and was neither retried
 *  (`retry_of`) nor archived; `superseded`: a retry or a later completed run with the same repo,
 *  workflow and title replaced it, but it is still open or unarchived; `parked`: an ask waits at its
 *  turn gate past a day. */
export type SystemUnresolvedWhy = 'failed' | 'superseded' | 'parked';

/** (api-types 0.140.0) The ways to resolve an unresolved run: `retry` (`POST /runs {retryOf}`),
 *  `archive` (`POST /runs/:id/resolve {action: 'archive', reason}`, a reason is required) and
 *  `close_superseded` (`POST /runs/:id/resolve {action: 'superseded', by}`). */
export type SystemResolveKind = 'retry' | 'archive' | 'close_superseded';

/** (api-types 0.140.0) One run nobody has resolved (`SystemSnapshot.unresolved[]`). */
export interface SystemUnresolvedItem {
  /** `unresolved:<runId>`. */
  id: string;
  runId: string;
  title: string;
  /** (api-types 0.142.0) The run's repo (`repo_ref`) and workflow, so a skin can group look-alike items; `null` when none. ABSENT before. */
  repo?: string | null;
  workflow?: string | null;
  /** The engine's status. */
  status: string;
  why: SystemUnresolvedWhy;
  /** Plain words ("failed 9 days ago", "superseded by 6f11390c, which delivered"). */
  reason: string;
  /** The run that superseded it, for `why: 'superseded'`. */
  supersededBy?: string;
  /** ISO-8601 of when it stopped moving (its end, or its gate's arrival); `null` when unknown. */
  since: string | null;
  /** What it cost. `costUsd`/`tokens` are `null` when the run's log carried no usage frame (or was
   *  not read yet); `wallMs` is launch to end (or to now while open), `null` for an undated run. */
  cost: { costUsd: number | null; tokens: { input: number; output: number } | null; wallMs: number | null };
  /** The resolutions that apply, best first. */
  actions: SystemResolveKind[];
}

/** (api-types 0.140.0) `POST /runs/:id/resolve`: resolve an unresolved run. `archive` needs a
 *  non-blank `reason` (a blank or missing one is a 400); `superseded` names the run that replaced it
 *  in `by` (an existing run, not itself). A run parked at a gate is stopped first, then archived; a
 *  run that is executing is refused (409). The archive note keeps the reason. */
export type ResolveRunRequest =
  | { action: 'archive'; reason: string }
  | { action: 'superseded'; by: string; reason?: string };

export interface ResolveRunResponse {
  runId: string;
  action: 'archive' | 'superseded';
  archived: true;
  /** The run was parked at a gate and was stopped before it was archived. */
  cancelled: boolean;
  /** The archive note written (`resolved: <reason>` or `superseded by <id>[: <reason>]`). */
  note: string;
}

// ── clis[] ──

/** `signed_in`: the roster reads the seat signed in (or not needing a sign-in) and no bench is
 *  active; `signed_out`: it needs a sign-in; `benched`: the engine benched it in a run on its own
 *  refusal (quota / 429, usage limit, not logged in…) and crew keeps it out of new launches until
 *  `benchedUntil`; `unknown`: the daemon cannot tell cheaply (the check has not answered). */
export type SystemCliState = 'signed_in' | 'signed_out' | 'benched' | 'unknown';

export interface SystemCli {
  cli: string;
  label: string;
  state: SystemCliState;
  /** Why the state is not `signed_in`, in the operator's words; `null` when it is. A seat the engine gives no work on
   *  this floor carries that reason instead, whatever its sign-in reads: the host-floor bench (only Claude Code and
   *  Codex get work on the host floor) or, when that bench could not be read, its own "could not read" sentence. */
  stateReason: string | null;
  /** ISO-8601 of when an active bench lifts; present only with `state: 'benched'`. */
  benchedUntil?: string;
  /** Whether the seat can be signed in from studio (a container sign-in or a login command). */
  canSignIn: boolean;
  /** May be seated as a judge/council member right now (the roster's `council_eligible`). */
  councilEligible: boolean;
  /** May be seated for work right now (the roster's `work_eligible`; absent there reads true) AND the engine gives
   *  it work on this floor: false for a seat the host floor benches, or whose bench could not be read. */
  workEligible: boolean;
  /** The installed version the roster's background probe read; `null` before the first reading. */
  version: string | null;
  /** The ACP version pin, when the seat is pinned: `matched: false` fails its governance closed. */
  versionPin: { pinned: string; observed: string | null; matched: boolean } | null;
  /** The engine's governance class for the seat, verbatim; `null` on an engine without it. */
  governanceClass: string | null;
  /** The governance mode per scope kind (`RosterSeat.governance_mode`); `null` when unread. */
  governanceMode: Record<string, string> | null;
  /** `wrapped` | `acp` — how the seat runs; `null` when the seat governance read failed. */
  transport: string | null;
  /** The seat's sandbox in words: `container` (the seat floor), `host:<launcher>`, `os_sandbox`,
   *  or `none`. */
  sandbox: string;
  /** The last seat-level error the daemon observed, or `null`. */
  lastError: { at: string; message: string } | null;
  /** The 7-day record folded from the run store; `null` when the engine has no event-log read
   *  binding, or the fold did not finish inside the snapshot's bound (`statsNote` says which). */
  stats: SystemCliStats | null;
  statsNote?: string;
  /** The `/diagnostics` facts for this CLI, verbatim: `acp` = `acp.byCli[cli]`, `seatGovernance`
   *  = its `seatGovernance.seats[]` entry, `health` = `RosterSeat.health`. */
  details: {
    acp: AcpCliDiagnostics | null;
    seatGovernance: DiagnosticsSeatGovernanceEntry | null;
    health: SeatHealth | null;
  };
}

/** A CLI's last 7 days, folded from the runs' durable event logs (event time, `ts`). */
export interface SystemCliStats {
  days: number;
  /** Window start, unix millis. Day buckets are 24 h slices from here. */
  since: number;
  /** When the fold ran (unix millis) — the stats are cached up to 30 s; every probe is not. */
  asOf: number;
  /** Distinct units dispatched to the CLI inside the window. */
  units: number;
  /** Of those, the units whose first gate evaluation in the window ran. */
  gated: number;
  /** Units whose first gate evaluation passed (combined, no denial). */
  firstPass: number;
  /** `round(firstPass / gated * 100)`; `null` when `gated` is 0. */
  passPct: number | null;
  /** Median of dispatch → captured output per unit attempt on this CLI, ms; `null` when none
   *  finished in the window. */
  medianUnitMs: number | null;
  /** `seatBenched` frames for the CLI whose reason is a quota / rate / usage limit (the 429s). */
  rateLimited: number;
  /** All `seatBenched` frames for the CLI (any reason). */
  benches: number;
  /** `acpFallback` frames for the CLI. */
  fallbacks: number;
  /** Units dispatched per 24 h slice, oldest first (`days` entries) — the sparkline. */
  perDay: number[];
  /** Tokens, only where the CLI reported them (`cliUsage`); ABSENT otherwise, never 0. */
  tokens?: { input: number; output: number };
  /** Dollar cost, only where a price was known; ABSENT otherwise, never 0. */
  costUsd?: number;
  /** Runs read for the fold, and whether the run cap cut the window. */
  runsRead: number;
  truncated: boolean;
}

// ── runs[] ──

/**
 * A run's computed liveness:
 * - `waiting_on_you` — paused at an open gate or question the operator answers (`gate` says which);
 * - `held` — paused and escalated (a failed floor, a judge that could not rule, a refused
 *   hand-over: `gateKind: 'escalation'`), or paused with no open gate on record;
 * - `stalled` — executing with no evidence (an event, unit output or a busy child process) for at
 *   least `stallAfterMs`;
 * - `quiet` — executing with no evidence for at least `quietAfterMs`;
 * - `working` — executing with evidence inside `quietAfterMs`. Never claimed without evidence: a
 *   run with no evidence on record at all reads `stalled` (or `quiet` when it began recently).
 */
export type SystemRunLiveness = 'waiting_on_you' | 'held' | 'stalled' | 'quiet' | 'working';

export interface SystemRun {
  runId: string;
  title: string;
  /** The engine's status (`SessionStatus`). */
  status: string;
  liveness: SystemRunLiveness;
  /** Plain-words why ("waiting on you: plan approval", "no event for 42 min"). */
  reason: string;
  /** The step the cursor unit is on, as display words: the step id its unit id names (`answer-1` → `answer 1`),
   *  else a named `phase_ref`, else its catalog entry, else its `stage`; an engine-numbered step (`unit-N`, `uN`)
   *  never shows. `null` before planning. */
  phase: string | null;
  /** The cursor unit's ord; `null` when none is in flight. */
  unitOrd: number | null;
  /** The seat on the cursor unit; `null` when none. */
  seat: string | null;
  /** ISO-8601 of the newest evidence of life (an event or a busy process); `null` when none is on
   *  record. */
  lastEventAt: string | null;
  /** Where `lastEventAt` came from: the durable event log, the live relay, or a busy process. */
  evidence: 'event_log' | 'relay' | 'process' | null;
  /** ms since `lastEventAt`; `null` when there is none. */
  quietForMs: number | null;
  /** The thresholds the verdict used (from `workerStallMinutes`). */
  quietAfterMs: number;
  stallAfterMs: number;
  /** The open gate or question, when the run waits on one. `receivedAt` (api-types 0.140.0): ISO-8601
   *  of the gate's arrival; `null`/ABSENT when unknown. */
  gate?: { interactionId: string | null; ord: number | null; kind: string | null; prompt: string | null; receivedAt?: string | null };
  /** ISO-8601 the run was launched, when known. */
  createdAt: string | null;
  /** (api-types next, wicked-crew#2007) `true` while the run's seat prints nothing but its CLI's reconnect line
   *  (it cannot reach its model): those lines are not output, so `lastEventAt` and the verdict ignore them and
   *  `reason` quotes the line. ABSENT otherwise, and on a held or waiting run. */
  reconnecting?: true;
}

// ── infra[] ──

export type SystemInfraKey =
  | 'daemon'
  | 'gateway'
  | 'broker'
  | 'interactive'
  | 'estate'
  | 'bus'
  | 'vault'
  | 'skills'
  | 'state_home'
  | 'stores'
  | 'seat_floor'
  | 'disk'
  | 'load'
  /** (0.155.0) The registered repositories' folders: `down` while any is missing (moved or deleted),
   *  naming each with its path; `details.missing` lists `{ id, name, path }`. ABSENT before. */
  | 'repos'
  /** (0.162.0) The container seats' images (wicked-core `seat-image status`): `down` when a missing
   *  seat image cannot be built (the operator's base is gone with no recipe, or an operator image is
   *  missing) or the runtime VM disk is at 92 % or more; `degraded` when roster images are missing
   *  (the next unit builds each first), not yet held against a runtime's image cleanup, the base is
   *  missing, or the VM disk is at 75 % or more (a kubelet deletes unheld images from 85 %);
   *  `unknown` when the engine, the roster or the disk could not be read. `details`: `images`
   *  (`base`, `baseRecipe`, `holdSupported`, `floor`, `seats[]` with `present`/`held`/
   *  `operatorImage`), `disk` (`totalBytes`, `availBytes`, `usedPct`), `missing`, `unheld`,
   *  `imageGcHighPct`, `rebuild` (a running or the last rebuild, its output's last lines live).
   *  `off` on the host floor. ABSENT before. */
  | 'seat_images'
  /** (api-types 0.207.0, k8s runner, wicked-crew#1504) The daemon's Kubernetes cluster (wicked-core `cluster status --json`, k8s runner):
   *  `down` when none is configured, it does not answer, or the agent-sandbox controller is not
   *  ready; `degraded` when it answers but its objects could not be read; `unknown` when the read
   *  timed out or failed; `off` on the host floor. `details`: `configured`, `reachable`, `kind`,
   *  `context`, `controllerReady`, `controllerVersion`, `gateway`, `runNamespaces`, `pendingPods`.
   *  On the container floor the `gateway` row reads the same document (the gateway is a Deployment
   *  in the daemon's namespace). ABSENT before. */
  | 'cluster'
  /** api-types 0.214.0 (crew#1527): whether delivery can push (the GitHub sign-in a pull request needs and the git
   *  author), the same answer as `SetupKnown.delivery`: `ok` = a pull request can push, `degraded` = it cannot,
   *  `off` = it cannot but the daemon defaults to local delivery; `details.ready` carries the answer's `ready`. */
  | 'delivery';

export interface SystemInfraRow {
  key: SystemInfraKey;
  label: string;
  state: SystemState;
  /** What the probe saw, in plain words. */
  reason: string;
  /** What fixes it; `null` when `ok` / `off`. */
  remedy: string | null;
  /** ISO-8601 of when this row's probe settled (or gave up). */
  checkedAt: string;
  /** How long the probe took, ms. */
  durationMs: number;
  /** The probe's own bound, ms (present on rows that spawn or dial). */
  timeoutMs?: number;
  /** The raw probe reading and the `/diagnostics` block(s) this row covers, verbatim
   *  (daemon: `components`, `daemon`, `recentErrors`, `ping`, `warnings`; stores: `stores`;
   *  skills: `skills`; state_home: `stateHome`; estate: `memoryStore`; vault: `vault`;
   *  seat_floor: `rosterFile`, `hostBoundary`, `roleFindings`). */
  details: Record<string, unknown>;
}

// ── governance[] ──

export type SystemGovernanceKey =
  | 'judges'
  | 'floor_outcomes'
  | 'qe_acceptance'
  | 'gates_answered'
  | 'dead_letters'
  | 'steering_rules'
  | 'findings'
  | 'store';

export interface SystemGovernanceCard {
  key: SystemGovernanceKey;
  label: string;
  state: SystemState;
  /** The headline number; `null` when the daemon cannot count it. */
  value: number | null;
  /** Counts behind the headline (floor outcomes by kind, gates by who…); absent when none. */
  breakdown?: Record<string, number>;
  /** Plain words: what the number means and where it came from. */
  reason: string;
  remedy: string | null;
  /** Window start (unix millis) for the 7-day cards; absent on point-in-time cards. */
  since?: number;
  /** The `/diagnostics` facts this card covers, verbatim (store/dead_letters/findings:
   *  `governance`; findings also `decisions` and the skills findings). */
  details?: Record<string, unknown>;
}

// ── Memory proposal queue (DES-MEM-FACETED-001 §5.0, api-types 0.21.0) ─────────

/**
 * A proposal's lifecycle state. A proposal is INERT while `pending` (never recalled/applied);
 * `approve` promotes its payload to the active store and marks it `approved`, `reject` marks it
 * `rejected`.
 */
export type ProposalState = 'pending' | 'approved' | 'rejected';

/**
 * One entry in the estate proposal queue — a type-generic, inert write agents submit and operators
 * decide (estate #162). The shape is the estate MCP `proposal.list` wire form verbatim.
 */
export interface Proposal {
  /** Stable proposal-node id. */
  id: string;
  /** `"memory"` | `"policy:<steering_type>"` | future — the router key `approve` promotes by. */
  kind_type: string;
  /** The proposed content (a memory body, a policy rule, …). Opaque here; narrowed by `kind_type`. */
  payload: unknown;
  /** Agent-declared orthogonal facets (axis → value). */
  facets: Record<string, string>;
  /** Run/unit/agent attribution — AUTHORITY-STAMPED by the estate MCP from its launch env, never
   *  taken from the submitter. Empty when the server had no `WICKED_RUN_*` env. */
  provenance: Record<string, string>;
  state: ProposalState;
  /** Unix seconds. */
  created_at: number;
  /** (crew#1261) Who rejected it and why, as crew recorded it. Absent means UNKNOWN: no decision on record (rejected
   *  outside crew, before crew recorded decisions, by a crew path that records none, or a trail that could not be read
   *  or written). Never infer who rejected a row from its absence. Absent on pending and approved rows. */
  decision?: ProposalDecision;
}

/** (crew#1261) Why a proposal ended `rejected`. `rejected`: turned down (by a person when `by` is `operator`).
 *  `replaced-by-edit`: an accept-with-edit approved an edited copy (`copy_id`) in its place. `withdrawn-copy`: an
 *  accept-with-edit's copy whose approve failed, withdrawn so a retry leaves no duplicate. */
/**
 * (crew#1261) Why a proposal was rejected:
 *  - `rejected`: a person turned it down (`POST /proposals/:id/reject`, dismissing its decision or its review
 *    recommendation).
 *  - `restated`: a person said its decision restates a rule they already have (the decision's "Same").
 *  - `replaced-by-edit`: an accept-with-edit approved an edited copy (`copy_id`) in its place.
 *  - `withdrawn-copy`: an accept-with-edit's copy whose approve failed, withdrawn so a retry leaves no duplicate.
 *  - `withdrawn`: crew withdrew a proposal it filed itself because what it was for did not happen (a widening that
 *    did not land, a memory edit that was undone).
 *  - `stale`: a memory replacement whose memory had since been edited or retired; approving it would bring retired
 *    words back.
 * A client that does not know a reason reads it as crew's own (never a person's).
 */
export type ProposalDecisionReason = 'rejected' | 'restated' | 'replaced-by-edit' | 'withdrawn-copy' | 'withdrawn' | 'stale';

/** (crew#1261) A rejection crew recorded. `by: 'operator'` only for a person's own decision (`rejected`,
 *  `restated`); `crew` for crew's own or a caller that is not a person. */
export interface ProposalDecision {
  by: 'operator' | 'crew';
  reason: ProposalDecisionReason;
  /** Unix seconds, like `created_at`. */
  at: number;
  /** `replaced-by-edit`: the approved copy that replaced it. */
  copy_id?: string;
}

/** `GET /proposals` query filters — both optional; omitting a filter lists across that dimension. */
export interface ListProposalsQuery {
  kind_type?: string;
  state?: ProposalState;
}

/** `GET /proposals` → 200. */
export interface ListProposalsResponse {
  proposals: Proposal[];
}

/**
 * The result of landing an approved POLICY proposal as a steering rule (DES-MEM-FACETED-001 §5.2).
 * estate performs no rules-write for a policy proposal (the AW-11 invariant) — it hands the payload
 * to crew, the one governed rules-write path, which shapes a `ConformanceRule` and upserts it. Like
 * the steering-author landing (crew#388) the estate decision (approve) stands regardless, so a
 * landing that could not complete reports `outcome:"failed"` with a loud, operator-readable `error`
 * (recoverable by hand via `POST /governance/rules`) rather than turning the approve into a 500.
 */
/**
 * (api-types 0.126.0) What a proposal is ABOUT — the one `reach` word for memories and policies.
 * `operator`: how the operator works (style, preferences, standing extra steps, standing rules) —
 * applies in EVERY project (a memory lands at the operator scope every recall includes; a rule lands
 * with no project). `project`: that project's or repo's code (a rule lands with `targets.project`).
 * `pattern` (memories only): a general pattern the person lets cross projects.
 */
export type PolicyReach = 'project' | 'operator';
export type MemoryReach = 'project' | 'pattern' | 'operator';

export interface PolicyLandingResult {
  /** `landed` = the steering rule is in the store and the proposal is approved; `failed` = no rule
   *  is in force — `error` says why. Since crew 0.13.3 the rule lands BEFORE estate marks the
   *  proposal approved, so on `failed` from `POST /proposals/:id/approve` the proposal is still
   *  pending and can be approved again (an older daemon left it approved with no rule). */
  outcome: 'landed' | 'failed';
  /** The upserted rule's id (deterministic `proposal:<proposalId>`, idempotent on replay). Present on `landed`. */
  ruleId?: string;
  /** (api-types 0.126.0) The reach the rule landed with: `operator` = every project, `project` =
   *  {@link PolicyLandingResult.project} only. Present on `landed` from crew ≥ 0.13.3. */
  reach?: PolicyReach;
  /** The steering type derived from the proposal's `kind_type` (`policy:<type>`). Present on `landed`. */
  steering_type?: SteeringType;
  /**
   * (api-types 0.77.0, DC-S3) The project the landed rule is scoped to — the proposal's `project`
   * facet (else, since crew 0.13.3, the project of the run that filed it), kept as
   * `targets.project` and confirmed by reading the rule back. Absent on a landing with no project
   * (the rule applies everywhere). A proposal scoped only to a `repo` that resolves to no project
   * fails instead of landing everywhere.
   */
  project?: string;
  /** Present iff `outcome:"failed"` — the loud reason the rule did not land. */
  error?: string;
}

/**
 * `POST /proposals/:id/approve` → 200. A MEMORY proposal is `promoted` (its payload is now an
 * active memory, `active_id`) and is complete. A POLICY proposal is `handed_off` — its `payload`
 * (`{ rule, severity }`) is still returned verbatim, and `landing` now reports the steering rule
 * crew created from it (`landing.outcome:"landed"` with the `ruleId`), or the loud reason it could
 * not (`landing.outcome:"failed"`). `landing` is absent only from responses served by a daemon
 * predating the policy→steering landing (forward-additive, DES-MEM-FACETED-001 §5.2).
 */
export type ApproveProposalResponse =
  | { outcome: 'promoted'; active_id: string; edited?: ProposalEdit }
  | { outcome: 'handed_off'; payload: unknown; landing?: PolicyLandingResult };

/**
 * `POST /proposals/:id/approve` body (api-types 0.49.0) — present only for an accept WITH an edit;
 * no body (or `{}`) is the plain approve. estate has no proposal edit, so the daemon submits the
 * edited copy to the same queue (`payload.edited_from = <id>`), approves it, then rejects the
 * original. `content` is for memory proposals only (400 otherwise; 404 when `id` is not pending;
 * 409 while another accept of the same `id` is in flight); a policy proposal takes `reach` alone.
 */
export interface ApproveProposalBody {
  /** The edited memory text (replaces `payload.content`). */
  content?: string;
  /** `"pattern"`: the copy drops its `project`/`repo` facets, so it may be recalled on ANY project
   *  (the human act that lets a pattern cross projects; refused on anything but a captured memory, `payload.capture: "memory"`).
   *  `"project"`: it stays scoped to its project — gaining the proposing run's project as its
   *  `project` facet when the worker filed none (400 when no project files that run). An accept
   *  that changes nothing the store keeps approves the original as filed (no copy, no `edited`).
   *  `"operator"` (api-types 0.126.0): the memory is about how the operator works — it lands at the
   *  operator scope, recalled in every project, with no project/repo facet pinning it to one.
   *  On a POLICY proposal (`reach` only, no `content`): `"operator"` lands the rule for every
   *  project, `"project"` for its project (400 when it names none); `"pattern"` is refused. */
  reach?: MemoryReach;
}

/**
 * `POST /proposals` body (api-types 0.54.0) — a skin files ONE memory into the review queue
 * (studio's takes: "prefers takes like X", filed when a person picks one of two candidate outputs;
 * the Memory page's add). The daemon files it as `kind_type: "memory"` with `payload {content, tier,
 * capture: "preference", source?}`; the kind is never the caller's (unknown keys are a 400).
 * Nothing is learned until the person accepts it on `/proposals`.
 */
export interface FileProposalBody {
  /** The preference in words (1–4000 chars, trimmed). */
  content: string;
  /** Becomes the `project` facet, so the preference is recalled on that project only. */
  project?: string;
  /** (api-types 0.228.0, studio#1095) Becomes the `repo` facet: recalled on that repository only (1–256 chars). It is a
   *  registered repository's id (`GET /repos`, as a run's `repo_ref` names it); one no registry row carries is a 400
   *  `repo_unknown`, and a registry that cannot be read a 503 (nothing is filed either way). */
  repo?: string;
  /** (api-types 0.228.0, studio#1095) The memory tier: a fact (`semantic`, the default), a how-to (`procedural`) or
   *  something that happened (`episodic`). Any other value is a 400. */
  tier?: FileProposalTier;
  /** Where the pick was made, e.g. `doc:<docId>@v3` (kept on the payload). */
  source?: string;
}

/** (api-types 0.228.0) The tiers `POST /proposals` files into. */
export type FileProposalTier = 'semantic' | 'procedural' | 'episodic';

/** `POST /proposals` → 201: the pending proposal's id. */
export interface FileProposalResponse {
  id: string;
}

/** An accept-with-edit's trail: the original proposal (now rejected) and the approved copy. */
export interface ProposalEdit {
  from: string;
  to: string;
  /** The copy was approved but rejecting the original failed: it is still pending, for the person
   *  to reject. Absent when the original was rejected. */
  originalPending?: true;
}

// ── Capture (Studio OS behaviour 8, api-types 0.49.0) ─────────────────────────────

/** One dropped text file (a transcript, meeting notes). */
export interface CaptureTextFile {
  name: string;
  text: string;
}

/** One dropped photo, read by a vision-capable seat. `mediaType` is image/png, image/jpeg,
 *  image/gif or image/webp. */
export interface CaptureImageFile {
  name: string;
  mediaType: string;
  dataBase64: string;
}

/**
 * `POST /projects/:id/capture` body: notes and/or files (at least one). The daemon lands them in a
 * per-run inbox and launches a repo-less run filed to the project (through `POST /runs`, so its
 * refusals are that route's). The run's output is proposals in the `/proposals` queue — each with
 * `kind_type: "memory"` (or `"policy:<type>"` for a rule), `payload.capture` = `intent` |
 * `choice` | `memory` | `rule` (a memory row filed before crew 0.13.3 may say `decision` for a
 * `choice`; `decision` on a POLICY row means the decision ledger filed it, DES-decision-capture), `provenance.run_id` = the returned `runId`, and `facets.project`
 * unless the team marked a memory `payload.reach: "pattern"` (the user decides on accept).
 */
export interface CaptureBody {
  notes?: string;
  files?: Array<CaptureTextFile | CaptureImageFile>;
  /** (crew ≥ 0.9.0) The explicit reduced-assurance opt-in, as `LaunchRunBody.reducedAssurance`. */
  reducedAssurance?: boolean;
  /** (api-types 0.234.0, crew#1884) A person's stand-in choice for this capture, as `LaunchRunBody.standIns`: the
   *  answer to the launch's `409 stand_in_choice` (relayed from `POST /runs`, like its other refusals). */
  standIns?: true;
}

/** `POST /projects/:id/capture` → 201. */
export interface CaptureResponse {
  runId: string;
  /** (crew ≥ 0.9.0) The launch's {@link LaunchAssuranceNotice}, when it answered one. */
  assuranceNotice?: LaunchAssuranceNotice;
}

// ── The Demo experience (wicked-studio#373, api-types 0.61.0) ────────────────────────────────

/**
 * `POST /projects/:id/demo` body: the app to film, who the demo is for and what to show. The daemon
 * mints the run's demo root, writes the brief there and launches the built-in `demo` preset (the
 * wicked-garden demo skill's plan → record → review) through `POST /runs`, so its refusals are that
 * route's. The demo root is the run's only extra write root; a caller never names it.
 */
export interface DemoLaunchBody {
  /** The running app (http or https). The recorder is read-only against it. */
  url: string;
  audience: string;
  show: string;
  /** (api-types 0.192.0) As {@link LaunchRunBody.shape}: must name a card whose launch is `demo`. */
  shape?: LaunchShape;
  /** The roster to seat the team from, as `POST /runs` takes it. Omit for the daemon's roster. */
  clisJson?: string;
  /** (crew ≥ 0.9.0) The explicit reduced-assurance opt-in, as `LaunchRunBody.reducedAssurance`. */
  reducedAssurance?: boolean;
}

/** `POST /projects/:id/demo` → 201. */
export interface DemoLaunchResponse {
  runId: string;
  /** (crew ≥ 0.9.0) The launch's {@link LaunchAssuranceNotice}, when it answered one. */
  assuranceNotice?: LaunchAssuranceNotice;
}

/** `PUT /runs/:id/demo/script` body: the presenter's edit of `script.md` (plan gate only; ≤ 256 KB). */
export interface DemoScriptBody {
  content: string;
}

/**
 * Where a demo run stands. `preparing` covers the PA's scope step and any phase the floor added before
 * `plan`; `team_gate` is the team plan's approval gate (`plan_approval`: the run holds a plan rev past
 * the accepted one), which opens before `plan` runs and is answered like any gate; `plan_gate` and `review_gate` are the run's human gates (answered through `POST /runs/:id/gate`:
 * approve, or `action: 'request_changes'` with the note as `amend` — at the plan gate it re-runs `plan`,
 * at the review gate it rewinds to `record`). The review gate is the one after `review` passed, or the
 * engine's escalation gate when the review did not pass (`review.rejected`).
 */
export type DemoStage =
  | 'preparing'
  | 'team_gate'
  | 'planning'
  | 'plan_gate'
  | 'recording'
  | 'reviewing'
  | 'review_gate'
  | 'done'
  | 'failed';

/** One chapter of the plan's `chapters.json`, with whether its segment has been recorded. */
export interface DemoChapter {
  /** `NN-slug` — the segment key record.mjs re-records by. */
  key: string;
  title: string;
  blurb: string;
  tags: string[];
  resets: string[];
  recorded: boolean;
}

/** A chapter marker of the stitched MP4 (record.mjs's `chapters.md`). */
export interface DemoMarker {
  /** `m:ss`. */
  at: string;
  sec: number;
  title: string;
}

/** One finding of the reviewer's verdict block. */
export interface DemoFinding {
  at: string;
  chapter: string;
  issue: string;
  verdict: 're-encode' | 're-record' | 'fix-app';
}

/** `GET /runs/:id/demo` → 200 (404 for a run that is not a demo run). */
export interface DemoView {
  runId: string;
  /** From the brief the daemon wrote. */
  url: string | null;
  audience: string | null;
  stage: DemoStage;
  /** `script.md` — the presenter script (null until `plan` writes it). */
  script: string | null;
  chapters: DemoChapter[];
  markers: DemoMarker[];
  /** Root-relative paths for `GET /runs/:id/demo/file?path=`. */
  sheets: Array<{ name: 'chapters' | 'joins' | 'end'; path: string }>;
  video: { path: string; bytes: number } | null;
  /** From the recorder's verdict (`record.json`; a hand recorder's `recording.json`): true only when every stitched
   *  segment was recorded read-only; null before a stitch (or from a recorder without the guard). */
  recording: { readOnly: boolean | null };
  /**
   * The reviewer's last output and its parsed verdict block (empty until `review` has finished).
   * `rejected`: the engine judged the review NOT PASS, so the review gate is its escalation gate — a
   * failed review cannot be accepted: approve re-runs the reviewer, `request_changes` sends the note back
   * to `plan` (the engine records a new approved storyline, DES-DEMO-RECORD-001; a demo recorded by a seat
   * before that sent it to `record`), reject cancels the run. The `demo-human-review` preset has no review
   * step: the person reviews the take at the `record` gate, and this stays empty.
   */
  review: { verdict: 'accept' | 'changes' | null; findings: DemoFinding[]; text: string | null; rejected: boolean };
  /** The seats that recorded and reviewed — evaluator ≠ creator puts them apart. `recorder` is null when the
   *  engine recorded (`producer.kind === 'engine'`). */
  seats: { recorder: string | null; reviewer: string | null };
  /**
   * (DES-DEMO-RECORD-001) Who made the recording: the engine's own `demo_record` Tool on the daemon host (`jail`:
   * the OS jail it ran in, `sandbox-exec`; null before a take), or a seat (a demo recorded before the engine
   * recorded them). Null before `record` exists. ABSENT from a daemon before this field.
   */
  producer?: { kind: 'engine'; tool: 'demo_record'; jail: string | null } | { kind: 'seat'; tool: null; jail: null } | null;
  /**
   * (DES-DEMO-RECORD-001 §3.3) The storyline as data (`storyline.json`): the APPROVED snapshot once the plan step
   * passed (what the plan gate shows and the engine records), else the plan's own file; null when there is none
   * or it is not JSON. Its shape is garden's demo skill `refs/storyline-json.md`. ABSENT from a daemon before this field.
   */
  storyline?: unknown | null;
  /** The script says which data is synthetic. */
  syntheticLabelled: boolean;
  /** The wicked-interactive document made from this run's demo (`POST /runs/:id/demo/document`), which the video
   *  editor re-cuts through `/projects/:projectId/interactive/d/:docId/api/demo/*`; null until made. ABSENT from a
   *  daemon before api-types 0.119.0. */
  document?: { projectId: string; docId: string } | null;
}

/** `POST /runs/:id/demo/document` → 200 (idempotent: `created:false` when it was made before). 404 not a demo run
 *  or no such project; 409 the run has not completed (or been cancelled) yet, or a chapter without a recorded segment; 502 the interactive
 *  bridge refused it; 503 the bridge is unavailable. */
export interface DemoDocumentResponse {
  projectId: string;
  docId: string;
  created: boolean;
}

/** What `POST /runs/:id/demo/export` makes (EP-C3; api-types 0.72.0). The MP4 itself needs no export: download `video.path`. */
export type DemoExportFormat = 'gif' | 'poster';

/**
 * `POST /runs/:id/demo/export` body (EP-C3; api-types 0.72.0). `gif` encodes the stitched MP4 into
 * `demo-video/demo.gif` (two-pass palette, 10 fps, 720 px wide); `poster` writes one frame to
 * `demo-video/poster.jpg`. The daemon encodes with ffmpeg off its event loop and a timeout (GIF 180 s,
 * poster 30 s), only at the review gate or once the run has ended. Refusals: 400 a bad body, 404 not a demo run, 409 no stitched MP4 yet / the run is still recording / `demo-video/` changed mid-encode, 422 no frame
 * at `atSec`, 502 ffmpeg failed, 503 no ffmpeg on the daemon host (`hint` says how to install it),
 * 504 the encode ran past its timeout. A second identical request while one encodes joins it.
 */
export interface DemoExportBody {
  format: DemoExportFormat;
  /** Poster only: the frame, in seconds from the start (0 … 86400). Default: the first chapter marker + 1 s, or 1 s with no markers. */
  atSec?: number;
}

/** `POST /runs/:id/demo/export` → 200: the file, ready for `GET /runs/:id/demo/file?path=`. */
export interface DemoExportResponse {
  format: DemoExportFormat;
  /** `demo-video/demo.gif` or `demo-video/poster.jpg` (root-relative). */
  path: string;
  bytes: number;
}

// ── Walkthroughs: the recording view (WT-W1, DES-walkthrough-proof §4.10; api-types 0.74.0) ──────

/**
 * Where a walkthrough stands (`WalkthroughView.state`), read from the run's walkthrough pair — the
 * `walkthrough_plan` unit (the author, an evaluator) and the `walkthrough_review` unit (the jailed
 * engine-run recorder) — and the recorder's files in the proof root.
 *
 *   - `authoring`     the author has not finished the storyline (also: the run has no walkthrough
 *                     step yet — `stepId` is then `null` and `cause` says so);
 *   - `linting`       the author's storyline was refused by its pinned lint (the unit was denied;
 *                     its escalation gate is open, `cause` is the lint's reason);
 *   - `starting_app`, `recording`, `judging`
 *                     the recorder is queued or running: its `progress.json` names the phase;
 *   - `passed`, `failed`, `inconclusive`
 *                     the recorder finished: `result.json`'s `overall` (PASS / FAIL / INCONCLUSIVE).
 *                     A finished recorder with no readable `result.json` reads `inconclusive` with
 *                     `cause: 'no_result'`.
 */
export type WalkthroughState =
  | 'authoring'
  | 'linting'
  | 'starting_app'
  | 'recording'
  | 'judging'
  | 'passed'
  | 'failed'
  | 'inconclusive';

/** One chapter's verdict, as the recorder's judge wrote it (§4.5). */
export type WalkthroughVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

/** One check of a chapter: what was captured on screen or underneath, and whether its verifier passed. */
export interface WalkthroughCheck {
  id: string;
  /** `on_screen`, `saved_state`, `events`, `side_effects`, `output`, `must_not_happen`, `cross_check`. */
  kind: string;
  /** The plain sentence the check proves. */
  sentence: string;
  /** `null` when the check never ran (its `ctx.check` was not reached, or the take was refused). */
  passed: boolean | null;
  /** Seconds into the chapter when the check was captured; `null` when it never ran. */
  atSec: number | null;
  /** Proof-root-relative paths (for `GET /runs/:id/walkthrough/file`). */
  evidence: string[];
  vaultEntry: string | null;
  detail: string | null;
}

/** A capped leg of a chapter (§4.5 "the honest cap"): e.g. the provider leg ran against a sink. */
export interface WalkthroughLeg {
  leg: string;
  claim_level: string;
  reason: string;
}

/** One chapter of a walkthrough: the demo chapter plus its verdict and checks. */
export interface WalkthroughChapter extends DemoChapter {
  /** 1-based position and the chapter count, for "chapter 2 of 5". */
  index: number;
  total: number;
  /** `null` until the judge has written it. */
  verdict: WalkthroughVerdict | null;
  /** How many takes the recorder made of this chapter (failed takes are kept, never stitched). */
  takes: number;
  /** Seconds into the chapter of the first failing check; `null` unless it failed. */
  failedAtSec: number | null;
  /** The failing frame (proof-root-relative), when the recorder kept one. */
  failedFrame: string | null;
  /** The plan step ids this chapter proves. */
  proves: string[];
  legs: WalkthroughLeg[];
  checks: WalkthroughCheck[];
}

/**
 * Per plan step, whether a sealed walkthrough proves it (§4.9). Computed at every read, never stored.
 * `checked`: every proving chapter of the newest sealed walkthrough passed; `failed`: one failed;
 * `claimed`: the step passed its own gate and no sealed chapter proves it; `owned_by_you`: the
 * accepted plan's override removed the walkthrough pair.
 */
export type WalkthroughCheckState = 'checked' | 'failed' | 'claimed' | 'owned_by_you';

export interface WalkthroughStepState {
  stepId: string;
  checkState: WalkthroughCheckState;
  provedBy: Array<{ chapter: string; atSec: number | null }>;
}

/**
 * `GET /runs/:id/walkthrough?step=` → 200 for every known run (404 for an unknown run, or a `step`
 * that names no walkthrough step of it). `step` is the `walkthrough_review` step id (or its author's
 * `walkthrough_plan` step id); omitted, the NEWEST pair. Studio polls it, as Demo mode polls `DemoView`.
 */
export interface WalkthroughView {
  runId: string;
  /** The `walkthrough_review` step id; `null` when the run has no walkthrough step. */
  stepId: string | null;
  /** The `walkthrough_plan` step that authored it; `null` when there is none. */
  planStepId: string | null;
  state: WalkthroughState;
  /** Why the state is what it is, when there is something to say (`no_walkthrough`, `no_evidence_root`,
   *  the recorder's own causes such as `unjailed_host`, `fixture_unavailable`, `storyline_refused`). */
  cause: string | null;
  /** Evaluator ≠ creator: the seat that wrote the checks, and the seats that built what they check. */
  seat: { evaluator: string | null; builders: string[] };
  /** The tree id the recorder recorded (`git archive` of it is what ran). */
  tree: string | null;
  /** Always `false`: a later creator step re-inserts the pair after it (§4.8). Kept so an old plan shape reads honestly. */
  stale: false;
  /** The take's seal was found in the engine store and every re-check against the files on disk held (WT-W2). */
  sealed: boolean;
  /** Proof-root-relative paths of the stitched take; `null` until there is one. */
  video: { mp4: string | null; poster: string | null; markers: DemoMarker[] };
  chapters: WalkthroughChapter[];
  /** Per creator step, the check state from THIS pair's take — computed at every read from its re-verified seal (WT-W2).
   *  With no pair because the accepted plan's override removed it, every finished creator step `owned_by_you` (0.88.1). */
  steps: WalkthroughStepState[];
}

/**
 * `GET /runs/:id/acceptance` → `walkthrough` (WT-W2, DES-walkthrough-proof §4.9; api-types 0.75.0):
 * the walkthrough half of the gate. One row per `walkthrough_review` step the run's requirement names,
 * each re-verified at this read — the seal (the last `WALKTHROUGH-SEAL` line of the recorder's
 * engine-captured output), `bundle_sha` recomputed from the proof root, and the proof root's stamped
 * ledger verdicts against the sealed chapter verdicts. The gate is deny-dominates across the repo
 * ledger and every row: a missing, mismatched ("changed after it was sealed") or non-PASS seal
 * denies. ABSENT when the requirement names no walkthrough step — except when the accepted plan's floor
 * override removed the walkthrough pair (§4.9; api-types 0.88.1): then it is present with `roots: []`,
 * `sealed: true` (nothing to seal) and every finished creator step `owned_by_you`.
 */
export interface RunAcceptanceWalkthrough {
  roots: Array<{ stepId: string; sealed: boolean; satisfied: boolean; reason: string }>;
  /** Every row's seal held. */
  sealed: boolean;
  /** Per creator step, from the NEWEST walkthrough of the run. */
  steps: WalkthroughStepState[];
}

/**
 * `GET /runs/:id/acceptance` → `summary` (WT-W3, DES-walkthrough-proof §4.8/§7; api-types 0.82.0): the
 * deliver card's ONE acceptance line, computed at the same read as the gate. `line` is plain words
 * ("Checked by a walkthrough: 3 of 3 steps at a1b2c3d."); it cites counts and the tree, never a path.
 */
export interface RunAcceptanceSummary {
  /** The run had something to prove (`gate.required`). */
  required: boolean;
  /** Deny-dominates across the repo ledger and every walkthrough (`gate.satisfied`). */
  satisfied: boolean;
  line: string;
  /** From the newest walkthrough; `null` when the requirement names none — unless the accepted plan's
   *  override removed the pair (then `tree` is `null` and `ownedByYou` counts the operator's steps). */
  walkthrough: {
    checked: number;
    failed: number;
    ownedByYou: number;
    /** Creator steps with a check state. */
    steps: number;
    /** Every walkthrough seal held. */
    sealed: boolean;
    /** The tree the newest seal binds; `null` with no seal. */
    tree: string | null;
  } | null;
}

/**
 * `PUT /runs/:id/walkthrough/storyline?step=` body (WT-W3, §4.8 "Edit the check"): the whole storyline
 * module text. Accepted only while that walkthrough's escalation gate is open (409
 * `no_open_escalation` otherwise), only from a human actor (403), at most 256 KB (413).
 */
export interface PutStorylineBody {
  storyline: string;
}

/** `PUT /runs/:id/walkthrough/storyline` → 200: crew wrote `author/<planStepId>/storyline.mjs`, marked `edited_by: human`. */
export interface PutStorylineResponse {
  runId: string;
  planStepId: string;
  sha256: string;
  edited_by: 'human';
  /** ISO-8601. */
  at: string;
}

/**
 * `GET /runs/:id/walkthrough/storyline?step=` → 200 (#782; api-types 0.89.0): the author's storyline
 * — `author/<planStepId>/storyline.mjs` — so "Edit the check" can prefill the box and send the edit
 * back through `PUT` ({@link PutStorylineBody}). Readable at any run status. `step` names the author or
 * its recorder (default: the newest pair). 404 `no_storyline` before the author wrote one; 409
 * `no_author` / `no_evidence_root` / `read_refused` (a link or a non-file, never followed); 413 over
 * 256 KB. `edited_by` / `at` come from crew's edit marker only when its `sha256` names THIS text.
 */
export interface WalkthroughStorylineView {
  runId: string;
  planStepId: string;
  storyline: string;
  sha256: string;
  edited_by: 'human' | null;
  /** ISO-8601 of the operator's edit; `null` when the text is the author's. */
  at: string | null;
}

/** `POST /proposals/:id/reject` → 200. */
export interface RejectProposalResponse {
  ok: true;
}

// ── Memory management (governed-knowledge surface, DES-MEM-FACETED-001, api-types 0.22.0) ──────
//
// The studio's surface for managing the memories that ALREADY exist in the operator store — the
// counterpart to the proposal queue (which decides learnings not yet stored). Backed by the estate
// MCP memory tools (memory.recall / memory.coverage / memory.erase) exposed over crew's /api/v1.
// The granularity is estate's, surfaced honestly: browse is query-based (no "list all"), and
// retire is SUBTREE-scoped (no per-id delete).

/**
 * One memory as browsed from the store (`GET /memory`, from estate `memory.recall`).
 *
 * estate `memory.recall` is query-based and token-budgeted — there is NO "list all" — and returns
 * `{ memory_id, scope, content, tier, score }` per item. It does NOT surface per-item `facets`, so
 * `facets` is presently always `{}` (kept in the shape for forward-compatibility and to mirror
 * `Proposal.facets`); `score` is the recall relevance score, absent when estate omits it.
 */
export interface MemoryItem {
  /** Stable memory-node id (estate `memory_id`). */
  id: string;
  /** The memory body. */
  content: string;
  /** Tier: `working` | `episodic` | `semantic` | `procedural` | `archival`. */
  tier: string;
  /** The memory's own hierarchical scope path (slash-separated `kind:id` segments; `""` = root). */
  scope: string;
  /** Orthogonal facets (axis → value) the memory is tagged with. Populated by estate `memory.list`
   *  (the management browse) — this is what powers the surface's facet filter. `{}` for an
   *  unfaceted memory (and for a `memory.recall`-sourced item, which carries no facets). */
  facets: Record<string, string>;
  /** Relevance score — only present on a `memory.recall` item; `memory.list` (the browse) is not
   *  relevance-ranked, so it is absent there. */
  score?: number;
  /**
   * Unix-SECONDS timestamp of when this memory FIRST entered the store — the "added" time the
   * governance surface sorts + date-filters on (api-types 0.23.0). Populated from estate
   * `memory.list`, which returns `created_at` per item; ABSENT — never fabricated — on a memory
   * whose creation time the store did not report (and on a `memory.recall`-sourced item, which
   * carries none). Additive: absence is the one spelling of "unknown", so a `since`/`until` filter
   * cannot assert an undated memory in range.
   */
  created_at?: number;
  /** (crew#1697) Unix SECONDS when the memory was soft-retired. Present only on a `GET /memory?retired=1` row (estate
   *  `memory.list {retired: true}`); a live memory never carries it. */
  retired_at?: number;
}

/**
 * `GET /memory` query filters. All optional. The browse itself lists the COMPLETE in-scope set via
 * estate `memory.list`; `query`, `facets`, and `limit` are applied server-side as post-filters over
 * that set (they are NOT a relevance query). `scope_prefix` is the only estate-side argument — a
 * subtree filter where `""`/omitted matches EVERY memory (the same predicate as retire). `query` is
 * a case-insensitive CONTENT substring match. `facets` is a JSON-encoded object of axis→value
 * strings; an item is kept only if it carries every pair. `limit` caps the returned ROW count.
 */
export interface ListMemoriesQuery {
  /** Case-insensitive content substring filter over the complete set. */
  query?: string;
  scope_prefix?: string;
  /** JSON-encoded `Record<string, string>` (axis→value); a malformed value is a 400. */
  facets?: string;
  /** Positive integer; caps the returned row count. */
  limit?: string;
  /**
   * Inclusive LOWER date bound (api-types 0.23.0): keep only memories with `created_at >= since`.
   * Unix SECONDS, a non-negative integer (a present-but-non-integer value is a 400). Applied
   * server-side over the loaded set, alongside `query`/`facets`. A memory with NO `created_at`
   * is EXCLUDED whenever `since` (or `until`) is set — an unknown creation time is not asserted
   * in range. Omitted ⇒ no lower bound.
   */
  since?: string;
  /**
   * Inclusive UPPER date bound (api-types 0.23.0): keep only memories with `created_at <= until`.
   * Same units/validation/undated-exclusion as {@link ListMemoriesQuery.since}. Omitted ⇒ no
   * upper bound.
   */
  until?: string;
  /**
   * (crew#1697) `1`/`true` lists the soft-RETIRED memories instead of the live ones (estate `memory.list {retired:
   * true}`), each with {@link MemoryItem.retired_at}; `0`/`false`/omitted lists the live ones. Any other value is a
   * 400. 501 `estate_upgrade_required` when the estate predates soft retire (wicked-estate#552). The other filters
   * apply to either list. Served when {@link HealthCapabilities.memoryRestore} is true.
   */
  retired?: string;
}

/** `GET /memory` → 200. */
export interface ListMemoriesResponse {
  memories: MemoryItem[];
  /** (api-types 0.97.0, crew#740) The store the list was read from. Absent on a daemon before it. */
  store?: MemoryStoreInfo;
}

/** `GET /memory/coverage` query — an optional subtree filter (`""`/omitted = global totals). */
export interface MemoryCoverageQuery {
  scope_prefix?: string;
}

/**
 * `GET /memory/coverage` → 200 (estate `memory.coverage`). Memory-node counts, optionally scoped to
 * a subtree: `total`, plus per-tier and per-kind breakdowns.
 */
export interface MemoryCoverageResponse {
  total: number;
  by_tier: Record<string, number>;
  by_kind: Record<string, number>;
}

/**
 * `POST /memory/retire` body. This retire is SUBTREE-scoped: estate `memory.erase` hard-deletes
 * EVERY memory whose scope equals or descends from `scope_prefix`. `scope_prefix` is required and
 * must be non-empty (estate refuses a total wipe) — the surface must show the operator the whole
 * subtree it will remove. To remove ONE row, use {@link RetireMemoryItemBody}.
 */
export interface RetireMemoryBody {
  scope_prefix: string;
}

/**
 * `POST /memory/retire-item` body (studio#206; api-types 0.60.0): exactly ONE memory, by the
 * `memory_id` `GET /memory` listed. Since crew#1697 a SOFT retire ({@link RetireMemoryItemResponse}): 404 when
 * no live memory has that id; 501 `estate_upgrade_required` when the estate predates soft retire
 * (wicked-estate#552) — nothing is changed then. To delete for good: {@link EraseMemoryItemBody}.
 */
export interface RetireMemoryItemBody {
  memory_id: string;
}

/** `POST /memory/retire` / `POST /memory/erase-item` → 200. How many memories were deleted for good
 *  (always 1 for `erase-item`). */
export interface RetireMemoryResponse {
  erased: number;
}

/**
 * (crew#1697) `POST /memory/retire-item` → 200: the memory was soft-retired (estate `memory.retire`). It is hidden
 * from every recall and from `GET /memory`, kept with its id, listed by `GET /memory?retired=1` and restored by
 * `POST /memory/unretire`. Always 1. (Before crew#1697 this route erased the memory and answered
 * {@link RetireMemoryResponse}; `POST /memory/erase-item` is that hard delete now.)
 */
export interface RetireMemoryItemResponse {
  retired: number;
}

/**
 * (crew#1697) `POST /memory/erase-item` body: delete ONE memory for good (estate `memory.erase {id}`), live or
 * retired; the right-to-erasure path. 404 when no memory has that id; 501 `estate_upgrade_required` when the estate
 * predates erase-by-id (wicked-estate#188). Answers {@link RetireMemoryResponse}.
 */
export interface EraseMemoryItemBody {
  memory_id: string;
}

/**
 * (crew#1697) `POST /memory/unretire` body: restore ONE soft-retired memory with the same id (estate
 * `memory.unretire`). 404 when no retired memory has that id; 501 `estate_upgrade_required` when the estate predates
 * soft retire (wicked-estate#552).
 */
export interface UnretireMemoryBody {
  memory_id: string;
}

/** (crew#1697) `POST /memory/unretire` → 200. Always 1. */
export interface UnretireMemoryResponse {
  restored: number;
}

/**
 * (crew#1697) `POST /knowledge/forget` body (estate `knowledge.forget`): hard-delete document knowledge by EXACTLY
 * one of `id` (one item; a document takes its chunks with it), `source` (every item ingested from that exact
 * source) or `scope_prefix` (a scope subtree; `""` needs `confirm_erase_all: true`). Other kinds (memories, code)
 * are never touched. A live data source's structure is skipped (counted in `skipped_live_source`) or, named by
 * `id`, refused with 409: it is refreshed through its source, not forgotten. 400 for a body that names none or more
 * than one target; 501 `estate_upgrade_required` when the estate predates forget (wicked-estate#553).
 */
export interface ForgetKnowledgeBody {
  id?: string;
  source?: string;
  scope_prefix?: string;
  confirm_erase_all?: boolean;
}

/** (crew#1697) `POST /knowledge/forget` → 200: how many items were deleted, and how many live-source items a
 *  `source`/`scope_prefix` target left in place. */
export interface ForgetKnowledgeResponse {
  forgotten: number;
  skipped_live_source: number;
}

/**
 * `POST /memory/edit` body (api-types 0.125.0; wicked-studio's Memory page): change ONE memory's
 * words. estate has no in-place update, so crew writes `content` as a new memory with the old one's
 * tier, scope and facets (`memory.capture`), then erases the old one by id. Erase-by-id is checked
 * before anything is written. When a later step does not answer as expected, crew re-reads the store:
 * a replacement that landed is a 200; a new copy beside a surviving old memory is taken back out.
 * 400: empty or unchanged `content`; 404: no memory has that id; 409: an edit of the same memory is in
 * flight; 501 `estate_upgrade_required`: the estate cannot erase by id (nothing was written); 502: an
 * estate step failed, and the error says what the store holds now (nothing changed, or which ids remain).
 */
export interface EditMemoryBody {
  memory_id: string;
  /** The new words (1–4000 chars, trimmed). */
  content: string;
}

/** `POST /memory/edit` → 200: the new memory's id and the id of the one it replaced (now erased). */
export interface EditMemoryResponse {
  memory_id: string;
  retired: string;
}

// ── Team events on the bus (DES-TEAMING-002 §6, wicked-core T1; api-types 0.41.0) ──────────────
//
// The `wicked.team.*` facts wicked-core publishes on the cross-product bus (`domain`
// `wicked-core`, `subdomain` `core.team`), one owner per type (DES-002 §7: E engine, S supervisor,
// R attempt runner). Crew publishes none of them: it relays and reads. Mirrors wicked-core
// `src/team/events.rs`; `packages/crew/tests/team-events.test.ts` pins every type against the
// engine's own round-trip fixtures by value. Payload keys are snake_case and every key is
// present (an absent value is `null`), except a plan step's optional fields, which a plan omits
// when unset. The embedded {@link TeamLedger} keeps DES-001 §7's camelCase.

/** The 25 `wicked.team.<noun>.<verb>` event types. */
export type TeamEventType =
  | 'wicked.team.path.started'
  | 'wicked.team.path.scored'
  | 'wicked.team.plan.proposed'
  | 'wicked.team.plan.revised'
  | 'wicked.team.plan.accepted'
  | 'wicked.team.plan.refused'
  | 'wicked.team.member.joined'
  | 'wicked.team.member.left'
  | 'wicked.team.step.claimed'
  | 'wicked.team.checkpoint.reached'
  | 'wicked.team.finding.raised'
  | 'wicked.team.advice.delivered'
  | 'wicked.team.advice.answered'
  | 'wicked.team.help.requested'
  | 'wicked.team.help.answered'
  | 'wicked.team.change.requested'
  | 'wicked.team.step.completed'
  | 'wicked.team.step.reviewed'
  | 'wicked.team.finding.settled'
  | 'wicked.team.council.called'
  /** (api-types 0.231.0, core#1822) The council's ballots started (type 27). */
  | 'wicked.team.council.convened'
  | 'wicked.team.council.ruled'
  | 'wicked.team.ledger.folded'
  | 'wicked.team.gate.opened'
  | 'wicked.team.gate.decided'
  | 'wicked.team.path.ended'
  /** (DES-ASK-TEAM-CHAT-001 §4.1; core ASK-K1a) The PA changed mid-path. */
  | 'wicked.team.path.repicked';

/** The fields every team payload carries. */
export interface TeamEnvelope {
  run_id: string;
  ord: number | null;
  attempt: number | null;
  /**
   * Who acted: a seated CLI instance (the PA, a member or the authoring monitor, e.g.
   * `'claude#1'`, `'claude#2'`, `'codex'`), `'engine'`, `'human'` or `'council:<task id>'`.
   */
  by: string;
  /** Epoch milliseconds at the producer. */
  at: number;
  /** The row this one answers, e.g. `'finding.raised#4'`. */
  re: string | null;
}

/** A plan step: a catalog entry plus the step fields a plan may set (omitted when unset). */
export interface TeamPlanStep {
  catalog: string;
  id: string;
  instructions?: string;
  owner?: 'pa' | 'team' | (string & {});
  depends_on?: string[];
  /** A raised gate, as the workflow's externally tagged `GateSpec`. */
  gate?: unknown;
  added_by?: 'plan' | 'floor' | (string & {});
  floor_reason?: string;
  late?: boolean;
  /** (crew#894, wicked-core#810) The step's worker pool. A plan step may only LOWER the catalog
   *  phase's pool; a raise is refused (`wicked.team.plan.refused`, reason `pool_raised`). Omitted
   *  when unset. */
  pool?: number;
  /** (crew#928, wicked-core#854) The step changes no file in the run's tree (capture-learnings'
   *  `capture`, steering-author's `propose`). A plan whose every creator step sets it, and that has
   *  no `run` step, may be scoped `SCOPE {"touch":[]}`, which scores 0. Set on a code phase it is
   *  refused (`writes_nothing_on_code`). Omitted when unset. */
  writes_nothing?: boolean;
  // (wicked-core#1259) The step's controls as the plan set them, carried on `plan.proposed`,
  // `plan.accepted` and `plan.revised` steps so a plan card shows what shapes the step's gates.
  // Display only (the engine composes from the plan itself); each is omitted when unset.
  /** The step runs code (a step may raise its entry's). */
  executes_code?: boolean;
  /** The validator the step pins. */
  validator_pin?: string;
  /** The step's output is an acceptance requirement of its run. */
  verified_evidence?: boolean;
  /** The step's output must end with a capture-report marker. */
  requires_capture_report?: boolean;
  /** (crew#1311) The step's output is an answer its caller reads: the substance floor asks only
   *  that an answer exists. */
  answer_only?: boolean;
  /** The deliverables the step must produce. */
  required_deliverables?: string[];
}

/**
 * The stable token of a plan-rule refusal (wicked-core `PlanRefusal::reason`). A refusal formatted
 * by the engine's `PlanRefusal` reads `<token>: <detail>`; a skin matches the token, never the
 * prose. NOT every `plan.refused` reason is one: some are plain text (an auto-mode floor override,
 * a held edit the run ended before applying), and a launch / preview / `propose_plan` error message
 * CONTAINS the refusal text behind a context prefix (`the plan is refused: <token>: …`), so search
 * for the token rather than splitting on the first `:`. Open-ended: the engine may add tokens.
 *
 *  - `pool_raised` (crew#894, wicked-core#810): a step raised its phase's pool.
 *  - `writes_nothing_on_code` (crew#928, wicked-core#854): `writes_nothing: true` on a step whose
 *    phase executes code.
 *  - `security_review_on_non_code_plan` (crew#928, wicked-core#846/#854): a `security_review` in a
 *    plan where no step does code work; its diff evidence floor could never pass. The detail names
 *    the step and either the held testing rule that added it (`rule TST-1002 requires it`) or `the
 *    plan authored it`. Raised mid-run (a rule fired by the diff re-score) it FAILS the run, and
 *    the run's error text carries the rule.
 */
export type PlanRefusalToken =
  | 'pool_raised'
  | 'writes_nothing_on_code'
  | 'security_review_on_non_code_plan'
  | (string & {});

export interface TeamPlanOverride {
  remove: string[];
  reason: string;
}

export type TeamPathStartedPayload = TeamEnvelope & {
  cli: string;
  selection: 'chosen' | 'random' | (string & {});
  roster: string[];
  request: string;
  workflow: string | null;
  plan: boolean;
};

export type TeamPathScoredPayload = TeamEnvelope & {
  /** `'intent:<proposal_id>'` | `'diff:<ord>:<attempt>:<rescore_seq>'`. */
  score_source: string;
  basis: 'intent' | 'diff' | (string & {});
  score: number;
  deterministic: number;
  reasons: string[];
  model: { add: number; rationale: string } | null;
  signals: {
    changed_symbols: number;
    dependents: number;
    products: number;
    contract_change: boolean;
    test_gap: number;
    critical: boolean;
    destructive: boolean;
    truncated: boolean;
  } | null;
  plan: { monitors: number; depth: string; post_hoc_reviewer: boolean; post_hoc_other_cli: boolean };
  tree: string | null;
};

export type TeamPlanProposedPayload = TeamEnvelope & {
  proposal_id: string;
  base_rev: number | null;
  kind: 'initial' | 'change' | 'edit' | (string & {});
  preset: string | null;
  steps: TeamPlanStep[];
  monitors: { asked: number };
  asks: string[];
  touch: string[];
  override: TeamPlanOverride | null;
  rationale: string;
};

export type TeamPlanRevisedPayload = TeamEnvelope & {
  plan_rev: number;
  proposal_id: string | null;
  reason: 'floor_raised' | 'pa_added' | 'member_request' | (string & {});
  from_band: string;
  to_band: string;
  high_risk: boolean;
  added: TeamPlanStep[];
};

export type TeamPlanAcceptedPayload = TeamEnvelope & {
  plan_rev: number;
  workflow_id: string;
  band: string;
  high_risk: boolean;
  mode: 'auto' | 'manual' | (string & {});
  steps: TeamPlanStep[];
  override: TeamPlanOverride | null;
  proposal_id: string | null;
  /**
   * (core TR-W1a) This rev's declared touch unioned with every earlier accepted rev's, first-seen
   * order, capped; absent on rows written before the field existed. `touch_source` names where
   * THIS rev's declared touch came from: `user` (the launch), `pa_scope` (the PA's SCOPE answer,
   * or — DES-TEAMING-002 rev 15 — the touch a first-creator PA `PLAN+` declared), `none`.
   */
  touch?: string[];
  touch_truncated?: boolean;
  touch_source?: 'user' | 'pa_scope' | 'none' | (string & {});
};

export type TeamPlanRefusedPayload = TeamEnvelope & {
  proposal_id: string;
  base_rev: number | null;
  /** The engine's refusal reason, verbatim. A plan-rule refusal reads `<token>: <detail>` with a
   *  {@link PlanRefusalToken} — e.g. `pool_raised` (crew#894, wicked-core#810: a plan step raised a
   *  phase's `pool`; a step may only lower it), `security_review_on_non_code_plan` or
   *  `writes_nothing_on_code` (crew#928); other reasons are plain text. A launch / preview /
   *  `propose_plan` error message contains the same text behind a context prefix. */
  reason: string;
};

export type TeamMemberJoinedPayload = TeamEnvelope & {
  member_id: string;
  open_seq: number;
  /**
   * (DES-ASK-TEAM-CHAT-001 §4.6; core ASK-K3a) `null` on a `status: 'failed'` row published when
   * no distinct seat exists to seat the member on (one signed-in seat); `member_id`/`open_seq`
   * are still minted, so the row keeps its key.
   */
  seat: string | null;
  role: 'monitor' | (string & {});
  status: 'attached' | 'failed' | (string & {});
  reason: string;
  error: string | null;
};

export type TeamMemberLeftPayload = TeamEnvelope & {
  member_id: string;
  open_seq: number;
  seat: string;
  status: 'completed' | 'budget_exhausted' | 'failed' | 'timed_out' | (string & {});
  batches: number;
  error: string | null;
};

export type TeamStepClaimedPayload = TeamEnvelope & {
  step_id: string;
  role: string;
  kind: string;
  phase: string;
  criterion: string;
  baseline_tree: string | null;
  repo: { workdir: string; git_dir: string } | null;
  code_graph_db: string | null;
  /** (crew#894, wicked-core#810) The monitor seat instances summoned beside the claiming creator
   *  (a pool > 1). Omitted when empty. */
  monitors?: string[];
};

export type TeamCheckpointReachedPayload = TeamEnvelope & {
  seq: number;
  tool_call_id: string;
  kind: string;
  title: string;
  status: 'completed' | 'failed' | (string & {});
  paths: string[];
};

export type TeamFindingRaisedPayload = TeamEnvelope & {
  raise_seq: number;
  finding_id: string;
  member_id: string;
  line_key: string | null;
  anchor: string | null;
  anchor_source: 'graph' | 'hunk' | 'none' | (string & {}) | null;
  severity: 'high' | 'medium' | (string & {});
  /**
   * (DES-ASK-TEAM-CHAT-001 §4.6; core ASK-K3a) What the finding cites: a line of the settled tree
   * (`tree`, absent on old rows) or a line of the step's output (`output`: `path` is the step id,
   * `line` a line of the output; the bar is `medium`).
   */
  target?: 'tree' | 'output' | (string & {});
  path: string;
  line: number;
  evidence: string;
  claim: string;
  suggestion: string | null;
  tree: string;
  in_diff: boolean;
  corroborated_by: string[];
  /** (core T6) The attempt that first raised it, when a redriven attempt carried it; else null. */
  carried_from_attempt?: number | null;
};

export type TeamAdviceDeliveredPayload = TeamEnvelope & {
  raise_seq: number;
  finding_id: string;
  /** The steer id | `'boundary:<step_id>:<attempt>'` | `'end:<attempt>'`. */
  delivery_id: string;
  steer_id: string | null;
  channel: 'acp_steering' | 'boundary' | 'none' | (string & {});
  outcome: 'injected' | 'turn_ended' | 'refused' | 'not_delivered' | (string & {});
  detail: string | null;
};

export type TeamAdviceAnsweredPayload = TeamEnvelope & {
  raise_seq: number;
  /** `'<step_id>:<attempt>'`. */
  answered_in: string;
  finding_id: string;
  disposition: 'accepted' | 'declined' | (string & {});
  reason: string;
};

export type TeamHelpRequestedPayload = TeamEnvelope & {
  help_id: string;
  help_seq: number;
  question: string;
  context: string;
};

export type TeamHelpAnsweredPayload = TeamEnvelope & {
  help_id: string;
  answer_id: string;
  /** `null` when `outcome` is not `answered` (core ASK-K3a). */
  answer: string | null;
  evidence: string[];
  /**
   * (DES-ASK-TEAM-CHAT-001 §4.5; core ASK-K3a) The help turn's terminal outcome, a fact on the row
   * S owns — never inferred from a missing row. Absent on old rows (= `answered`).
   */
  outcome?: 'answered' | 'timed_out' | 'failed' | 'no_member' | (string & {});
  /** Why, for a non-`answered` outcome. */
  error?: string | null;
};

export type TeamChangeRequestedPayload = TeamEnvelope & {
  change_id: string;
  change_seq: number;
  steps: TeamPlanStep[];
  reason: string;
};

export type TeamStepCompletedPayload = TeamEnvelope & {
  step_id: string;
  status: 'ok' | 'failed' | 'cancelled' | 'elicitation_failed' | 'timed_out' | (string & {});
  tree: string | null;
  output_bytes: number;
  output_ref: string;
  /**
   * (core ASK-K3c) The attempt's `[team advice]` boundary block reached a seat turn. Omitted
   * when false (old rows read false).
   */
  answers_presented?: boolean;
};

export type TeamStepReviewedPayload = TeamEnvelope & {
  step_id: string;
  verdict: 'accepted' | 'rejected' | (string & {});
  to: 'member' | 'pa' | (string & {}) | null;
  reason: string;
  /** (core T6) The attempt of `step_id` the verdict is about; null on rows written before it existed. */
  reviewed_attempt?: number | null;
};

export type TeamFindingSettledPayload = TeamEnvelope & {
  raise_seq: number;
  finding_id: string;
  status: 'held' | 'withdrawn' | 'superseded' | (string & {});
  reason: string;
  final_line: number | null;
};

export type TeamCouncilCalledPayload = TeamEnvelope & {
  /** `'finding:<raise_seq>'` | `'step:<step_id>:<attempt>'`. */
  subject: string;
  finding_id: string | null;
  trigger: 'unresolved_high' | 'member_step' | (string & {});
  question: string;
  positions: { by: string; position: string; reason: string }[];
  evidence: string;
  excluded_seats: string[];
  transcript: number[];
};

/** (api-types 0.231.0, core#1822, DES-STANDIN-001 §3.11) A council's ballots STARTED: published before any ballot
 *  returns. A `council.called` with no `council.convened` never voted (its ruling reads `not_convened`, never
 *  `timeout`). */
export type TeamCouncilConvenedPayload = TeamEnvelope & {
  /** The `council.called` subject. */
  subject: string;
  finding_id: string | null;
  /** The seats whose ballots started. */
  seats: string[];
};

export type TeamCouncilRuledPayload = TeamEnvelope & {
  subject: string;
  verdict: 'yes' | 'no' | 'no_verdict' | (string & {});
  /** (api-types 0.231.0) `not_convened`: no ballot started (the council never met); `detail` says why. */
  reason: 'no_quorum' | 'seats_benched' | 'error' | 'timeout' | 'cap' | 'not_convened' | (string & {}) | null;
  /** (api-types 0.231.0, core#1822) Why, in words, on a `not_convened` no-verdict ("another council held the host
   *  slot"). ABSENT otherwise and on rows recorded before it. */
  detail?: string;
  /** (api-types 0.231.0, DES-STANDIN-001 §5.1) Who sat, real or stand-in, on a stand-in-aware run. */
  roles?: RoleRecord[];
  independence?: Independence;
  task_id: string | null;
  consensus: boolean;
  agreement_pct: number;
  dissent: string[];
  returned: number;
  seated: number;
  /** (api-types 0.109.0, core#888) The seats drawn onto the council, the draw's seed, and the
   *  eligible seats it was drawn from. ABSENT when nothing was convened or on an older engine. */
  seats?: string[];
  seed?: number;
  eligible?: string[];
};

/**
 * A one-off council's verdict on a dispute (DES-001 §6.3). (api-types 0.109.0, core#888) `seats`
 * names WHO decided — the seats drawn onto the council (empty when none was convened, or on an
 * older engine) — and `seed` is the random draw's seed: re-drawing with it seats the same council.
 * `seed` is ABSENT when no council was drawn or on an older engine.
 */
export interface TeamDispute {
  verdict: 'yes' | 'no' | 'no_verdict' | (string & {});
  agreementPct: number | null;
  dissent: number | null;
  seats: string[];
  seed?: number;
  /** (api-types 0.231.0) `not_convened` joins the reasons: the council never met (`detail` says why). */
  reason: string | null;
  /** (api-types 0.231.0, core#1822) Why, in words, on `not_convened`. ABSENT otherwise. */
  detail?: string;
  /** (api-types 0.231.0, DES-STANDIN-001 §5.1) Who sat, real or stand-in, on a stand-in-aware run. */
  roles?: RoleRecord[];
  independence?: Independence;
}

/** DES-001 §7 `teamLedger.findings[]` (camelCase). */
export interface TeamLedgerFinding {
  findingId: string;
  monitorId: string;
  seat: string;
  severity: 'high' | 'medium' | (string & {});
  path: string;
  line: number;
  evidence: string;
  claim: string;
  suggestion: string | null;
  tree: string;
  inDiff: boolean;
  finalLine: number | null;
  corroboratedBy: string[];
  delivery: 'injected' | 'not_delivered' | (string & {});
  status: 'accepted' | 'declined' | 'withdrawn' | 'unanswered' | 'superseded' | (string & {});
  workerReason: string | null;
  monitorReply: { kind: 'hold' | 'withdraw' | (string & {}); reason: string } | null;
  dispute: TeamDispute | null;
  /**
   * (T6, api-types 0.42.0) The enclosing location the finding id is minted over (git's funcname
   * heuristic). Omitted when file-level.
   */
  anchor?: string;
  /** (T6, api-types 0.42.0) The attempt that first raised it, when it was carried into a redriven attempt. Omitted otherwise. */
  carriedFromAttempt?: number;
}

/**
 * (T6, DES-002 §8.8; api-types 0.42.0) The PA's review of a member's step, as the attempt that
 * carried the review recorded it.
 */
export interface TeamStepReview {
  stepId: string;
  /** The member attempt the review is about. */
  reviewedAttempt: number;
  verdict: 'accepted' | 'rejected' | (string & {});
  to: 'member' | 'pa' | (string & {}) | null;
  reason: string;
  /** On a rejection: `true` the member held (`HOLD`), `false` it accepted, `null` no answer on record. */
  held: boolean | null;
  memberReason: string | null;
  /** The one-off council a hold convened. */
  dispute: TeamLedgerFinding['dispute'];
}

/** DES-001 §7 `teamLedger` without its envelope: the fold of one attempt's team stream. */
export interface TeamLedger {
  finalPass: 'completed' | 'timed_out' | 'skipped' | 'stream_gap' | (string & {});
  renderedToJudge: boolean;
  teamPause: boolean;
  monitors: {
    monitorId: string;
    seat: string;
    batches: number;
    status: 'completed' | 'budget_exhausted' | 'failed' | 'timed_out' | (string & {});
    error: string | null;
  }[];
  findings: TeamLedgerFinding[];
  rejected: { malformed: number; belowBar: number; unconfirmed: number; duplicate: number };
  /** (T6, api-types 0.42.0) The PA's reviews of member steps this attempt carried. Omitted when none. */
  stepReviews?: TeamStepReview[];
}

export type TeamLedgerFoldedPayload = TeamEnvelope & {
  final_pass: 'completed' | 'timed_out' | 'skipped' | 'stream_gap' | (string & {});
  ledger: TeamLedger;
  transport: 'bus' | 'none' | (string & {});
  transcript: {
    from_event_id: number;
    to_event_id: number;
    count: number;
    truncated: boolean;
    events: { event_id: number; event_type: string; payload: unknown }[];
  };
};

/** `gate.opened`'s kind-specific fields, discriminated on `kind`. */
export type TeamGateOpenedPayload = TeamEnvelope & { gate_id: string } & (
  | { kind: 'unit_review'; ledger_ref: string | null; ledger_source: 'folded' | 'synthesized' | 'no_bus' | (string & {}) }
  | {
      kind: 'plan_approval';
      reviewing_ord: number;
      plan_rev: number;
      band: string;
      high_risk: boolean;
      mode: 'auto' | 'manual' | (string & {});
      reason: 'manual_mode' | 'high_risk' | 'into_high_risk' | 'override' | (string & {});
      diff: { from_rev: number | null; added: string[] };
    }
  | { kind: 'team_dispute'; finding_ids: string[] }
  | { kind: 'team_transport'; fact: string; reason: string }
);

export type TeamGateDecidedPayload = TeamEnvelope & {
  gate_id: string;
  kind: 'unit_review' | 'plan_approval' | 'team_dispute' | 'team_transport' | (string & {});
  decision:
    | 'allow'
    | 'deny'
    | 'paused'
    | 'human_approved'
    | 'human_amended'
    | 'human_rejected'
    | (string & {});
  combined: boolean | null;
  team_pause: boolean;
  unresolved: string[];
};

export type TeamPathEndedPayload = TeamEnvelope & {
  status: 'completed' | 'failed' | 'cancelled' | (string & {});
};

/**
 * (DES-ASK-TEAM-CHAT-001 §4.1; core ASK-K1a) `wicked.team.path.repicked` (E): a PA step's attempt
 * ended for a seat cause (`timed_out`, `failed`, a seat refusal's class) and another eligible seat
 * took over as the PA. The envelope's `ord`/`attempt` name the step; it is redispatched as
 * attempt+1 on `to`. Keyed by `pick_seq`, the engine's per-run re-pick counter (from 1).
 */
export type TeamPathRepickedPayload = TeamEnvelope & {
  from: string;
  to: string;
  reason: string;
  /** Always `'random'`: a re-pick is never the operator's choice. */
  selection: 'random' | (string & {});
  pick_seq: number;
};

/** Each team event type's payload. */
export interface TeamEventPayloads {
  'wicked.team.path.started': TeamPathStartedPayload;
  'wicked.team.path.scored': TeamPathScoredPayload;
  'wicked.team.plan.proposed': TeamPlanProposedPayload;
  'wicked.team.plan.revised': TeamPlanRevisedPayload;
  'wicked.team.plan.accepted': TeamPlanAcceptedPayload;
  'wicked.team.plan.refused': TeamPlanRefusedPayload;
  'wicked.team.member.joined': TeamMemberJoinedPayload;
  'wicked.team.member.left': TeamMemberLeftPayload;
  'wicked.team.step.claimed': TeamStepClaimedPayload;
  'wicked.team.checkpoint.reached': TeamCheckpointReachedPayload;
  'wicked.team.finding.raised': TeamFindingRaisedPayload;
  'wicked.team.advice.delivered': TeamAdviceDeliveredPayload;
  'wicked.team.advice.answered': TeamAdviceAnsweredPayload;
  'wicked.team.help.requested': TeamHelpRequestedPayload;
  'wicked.team.help.answered': TeamHelpAnsweredPayload;
  'wicked.team.change.requested': TeamChangeRequestedPayload;
  'wicked.team.step.completed': TeamStepCompletedPayload;
  'wicked.team.step.reviewed': TeamStepReviewedPayload;
  'wicked.team.finding.settled': TeamFindingSettledPayload;
  'wicked.team.council.called': TeamCouncilCalledPayload;
  'wicked.team.council.convened': TeamCouncilConvenedPayload;
  'wicked.team.council.ruled': TeamCouncilRuledPayload;
  'wicked.team.ledger.folded': TeamLedgerFoldedPayload;
  'wicked.team.gate.opened': TeamGateOpenedPayload;
  'wicked.team.gate.decided': TeamGateDecidedPayload;
  'wicked.team.path.ended': TeamPathEndedPayload;
  'wicked.team.path.repicked': TeamPathRepickedPayload;
}

/** One team bus row, discriminated on `event_type`. */
export type TeamBusEvent = {
  [K in TeamEventType]: { event_type: K; payload: TeamEventPayloads[K] };
}[TeamEventType];

// ── The crew team surface (DES-TEAMING-002 T8; api-types 0.42.0) ─────────────────────────────
//
// Commands go through the API, facts go on the bus (§4.0). Crew RELAYS the engine's
// `wicked.team.*` rows onto `/ws`, READS them back per run, and POSTs commands to the engine. It
// publishes no team row.

/**
 * A `/ws` frame carrying one `wicked.team.*` bus row, relayed verbatim (the `interactiveEvent`
 * pattern). `project_id` is set when the run's membership files it, as on every other frame.
 */
export interface TeamEventFrame {
  type: 'teamEvent';
  /** The whole bus row as wicked-bus delivers it. */
  event: TeamBusEvent & { event_id: number; [k: string]: unknown };
  project_id?: string;
}

// ── The watch registry wire contract (DES-TRIGGER-REGISTRY-001 §4.5; TR-W4; api-types 0.70.0) ──
//
// The registry is advisory by construction: a watch row can never allow, approve or block. Its
// facts are two bus types owned by crew (`wicked.crew.watch_finding.{raised,cleared}`), relayed
// onto `/ws` as {@link WatchEventFrame} by a bus tap (never broadcast directly, so the socket and
// the record cannot disagree). Types only: the runtime lands in TR-W5a, and a daemon without it
// simply never sends these frames or serves these routes.

/** The two bus types the watch registry publishes. */
export type WatchEventType = 'wicked.crew.watch_finding.raised' | 'wicked.crew.watch_finding.cleared';

/** How a watch row is meant: a contradiction in the work's own evidence, a look-worthy flag, or a candidate rule for the review queue. */
export type WatchEmitAs = 'finding' | 'flag' | 'proposal';
export type WatchSeverity = 'high' | 'medium' | 'info';
/** The Watchtower's kind column. There is no `needs` kind: needs-you stays studio's own fold. */
export type WatchKind = 'problem' | 'decision' | 'done' | 'quiet' | 'delivery';
/** `p0` is never shed; `p1` is shed after `p2` when the push ring overflows. */
export type WatchPriority = 'p0' | 'p1' | 'p2';

/** Where in the run a watch row points: "Jump in" scrolls to the nearest event at or after `at`. */
export interface WatchAnchor {
  run_id: string;
  ord: number | null;
  attempt: number | null;
  /** Unix millis of the source event. */
  at: number;
}

/** One piece of evidence a watch row cites. `run_event` names a persisted CoreEvent; `bus_row` a bus row. */
export interface WatchEvidenceRef {
  kind: 'run_event' | 'bus_row' | (string & {});
  type: string;
  ord?: number | null;
  attempt?: number | null;
  /** For `bus_row`: the cited row's `event_id`. */
  event_id?: number;
}

/**
 * The payload of `wicked.crew.watch_finding.raised`. Its first six fields are the team
 * envelope's (`DES-TEAMING-002` §4.4). `watch_id` is `"w-"` + the deterministic key over
 * (`run_id | "-"`, `entry_id`, `entry_version`, `subject`), so a replay or a redelivery resolves to
 * the same row.
 */
export interface WatchFinding {
  /** `null` for a row no run owns (a registry-internal flag such as `registry-lagging`). */
  run_id: string | null;
  ord: number | null;
  attempt: number | null;
  /** `"watch:<entry_id>@<entry_version>"`. */
  by: string;
  /** Unix millis the row was produced. */
  at: number;
  /** What it answers: `"<CoreEvent type>#<ord>:<attempt>"`, or a bus source row's idempotency key. */
  re: string;
  watch_id: string;
  entry_id: string;
  entry_version: number;
  /** `"deterministic:<name>"` or `"llm:<prompt-ref>@<n>"`. */
  check: string;
  kind: WatchEmitAs;
  severity: WatchSeverity;
  watch_kind: WatchKind;
  /** `"gate"`: render as one line on the open gate's existing row, never a new row. */
  attach: 'gate' | null;
  /** The run's project membership, as the relay tags frames; absent when the run is unfiled. */
  project_id?: string;
  /** The one plain sentence the Watchtower shows. */
  sentence: string;
  /** Entry-specific facts, at most 4 KB, redacted. */
  facts: Record<string, unknown>;
  anchor: WatchAnchor | null;
  evidence: WatchEvidenceRef[];
  /** Set for an `llm:*` check only. */
  model: { seat: string; model: string; latency_ms: number } | null;
  /** How many later rows this roll-up stands for (`0` on an ordinary row). */
  rolled_up: number;
}

/** The fields every `wicked.crew.watch_finding.cleared` payload carries. */
export interface WatchFindingClearedBase {
  run_id: string | null;
  ord: number | null;
  attempt: number | null;
  by: string;
  at: number;
  re: string;
  /** The raised row this clears. */
  watch_id: string;
  entry_id: string;
  entry_version: number;
  project_id?: string;
}

/**
 * The payload of `wicked.crew.watch_finding.cleared`, discriminated on `reason`: the raised row
 * `watch_id` names is resolved (a later attempt passed, the worker produced output), dismissed by
 * the operator ("Seen, not a problem": `dismissed_by` says who), or replaced by a roll-up
 * (`replaced_by` names it). The set is closed on purpose: no clearing reason is allow-like.
 */
export type WatchFindingCleared =
  | (WatchFindingClearedBase & { reason: 'resolved' })
  | (WatchFindingClearedBase & { reason: 'dismissed'; dismissed_by: string })
  | (WatchFindingClearedBase & { reason: 'rolled_up'; replaced_by: string });

export interface WatchEventPayloads {
  'wicked.crew.watch_finding.raised': WatchFinding;
  'wicked.crew.watch_finding.cleared': WatchFindingCleared;
}

/** One watch bus row, discriminated on `event_type`. */
export type WatchBusEvent = {
  [K in WatchEventType]: { event_type: K; payload: WatchEventPayloads[K] };
}[WatchEventType];

/**
 * A `/ws` frame carrying one `wicked.crew.watch_finding.*` bus row, relayed verbatim (the
 * {@link TeamEventFrame} pattern). `project_id` is set when the run's membership files it.
 */
export interface WatchEventFrame {
  type: 'watchEvent';
  /** The whole bus row as wicked-bus delivers it. */
  event: WatchBusEvent & { event_id: number; [k: string]: unknown };
  project_id?: string;
}

/**
 * What one check can see on one run. Studio never renders an empty list as "all clear" when an entry
 * was `not_checked`; a `not_checked` entry always says why, in plain words ("no declared scope", "the
 * daemon was down").
 */
export type WatchCoverage =
  | { entry_id: string; state: 'checked' }
  | { entry_id: string; state: 'not_checked'; reason: string };

/** `GET /watch?project=&kind=&run=&since=&limit=`: the feed fold, newest first. */
export interface WatchFeedResponse {
  findings: WatchFinding[];
  /**
   * The clearing rows of the findings on this page (a late join folds them as the live
   * `watch_finding.cleared` frames would: Fixed, Dismissed, rolled up). api-types 0.73.0.
   */
  cleared?: WatchFindingCleared[];
  /**
   * Present with `run=` only. On an ENDED run (crew#828) an entry that saw nothing to judge says
   * "nothing to check: …", never the in-progress "… yet".
   */
  coverage?: WatchCoverage[];
  /**
   * (crew#828) With `run=` only, and only when the run ENDED having recorded no events at all (it ran
   * before the checks existed, or ungoverned): ONE line for the whole coverage block, which a skin
   * renders instead of the per-entry rows (each of those carries the same reason). ABSENT otherwise.
   */
  coverage_summary?: { state: 'no_evidence'; reason: string };
}

/**
 * Where an entry's key point comes from. `core`: a CoreEvent from the daemon fan-in. `bus`: a pulled
 * 4-segment bus type. `watchdog`: a stall-watchdog frame (`workerStalled`, …). `internal`: the
 * registry's own tick or check-failure report (`registry-lagging`, `registry-check-failed`).
 * (api-types 0.73.0 adds `watchdog` and `internal`.)
 */
export type WatchEntrySource = 'core' | 'bus' | 'watchdog' | 'internal';

/** Who changed one operator setting of an entry, and when (stamped by the daemon, never the caller). */
export interface WatchSettingStamp {
  by: string;
  /** Unix millis. */
  at: number;
}

/** One entry's operator override in `SystemSettings.watch.entries`. */
export interface WatchEntryOverride {
  enabled?: boolean;
  /** Merged over the shipped threshold, validated by the entry's check. */
  threshold?: Record<string, unknown>;
  /** Daemon-stamped; a caller cannot set these. */
  enabled_changed?: WatchSettingStamp;
  threshold_changed?: WatchSettingStamp;
}

/** `SystemSettings.watch`. */
export interface WatchSettings {
  entries?: Record<string, WatchEntryOverride>;
  /** The LLM lane (off by default; TR-W9). */
  llm?: boolean;
}

/**
 * One registry entry (`packages/crew/watch/entries/<id>.json`), as `GET /watch/entries` serves it:
 * the effective entry (the operator's `enabled` / `threshold` override applied) plus its threshold
 * in plain words. The schema has no allow-like `emit.as` value.
 */
export interface WatchEntry {
  /** Stable, `[a-z0-9-]{3,48}`; equals the file name. */
  id: string;
  /** Bumped on any semantic change; part of every finding key. */
  version: number;
  /** See {@link WatchEntrySource}. A `bus` type is a 4-segment `wicked.<domain>.<noun>.<verb>` type. */
  on: { source: WatchEntrySource; type: string };
  /**
   * (api-types 0.81.0, TR-W5b) The key points the check JOINS to its trigger — "the same unit's
   * `repoChecksEvaluated`", "the cursor unit's latest `unitOutputCaptured`". They reach the check
   * unfiltered so it can fold them; only `on` (with `filter`) triggers a row. Absent = none.
   */
  join?: Array<{ source: Exclude<WatchEntrySource, 'internal'>; type: string }>;
  /** JSON-path equality, AND of keys; an array means "any of". */
  filter: Record<string, unknown>;
  check: string;
  params: Record<string, unknown>;
  threshold: Record<string, unknown>;
  emit: {
    as: WatchEmitAs;
    severity: WatchSeverity;
    watch_kind: WatchKind;
    attach: 'gate' | null;
    /** Past `per_run`, one roll-up replaces the rest. */
    rate: { per_run: number };
  };
  priority: WatchPriority;
  enabled: boolean;
  /** The threshold in plain words, for "When Studio speaks up". Always set on `GET /watch/entries`. */
  threshold_text: string;
}

/** Who changed an operator-adjustable entry setting, and when (read from the `settings.updated` audit entry). */
export interface WatchEntryChange {
  id: string;
  by: string;
  /** Unix millis. */
  at: number;
}

/** `GET /watch/health`. Every turned-off entry and every changed threshold is listed with who and when. */
export interface WatchHealth {
  /** The registry is running. `false` ⇒ `reason` says why. */
  armed: boolean;
  reason: string | null;
  sources: {
    bus: 'ok' | 'lagging' | 'down' | (string & {});
    core: 'ok' | 'lagging' | 'down' | (string & {});
    watchdog: 'ok' | 'lagging' | 'down' | (string & {});
  };
  queue: { depth: number; hwm: number; shed_by_priority: Record<WatchPriority, number> };
  tail_lag_ms: number;
  emit: { failed: number };
  entries: {
    loaded: number;
    refused: Array<{ id: string; reason: string }>;
    off: WatchEntryChange[];
    thresholds_changed: WatchEntryChange[];
  };
  llm: { enabled: boolean; inflight: number; timeouts: number; skipped_no_seat: number };
  /** `core_gap: true`: runs that started and ended while the daemon was down were not evaluated this boot. */
  replay?: { core_gap: boolean };
}

/** One `wicked.team.*` bus row as `GET /runs/:id/team` returns it. */
export type TeamRow = TeamBusEvent & {
  event_id: number;
  /** wicked-bus `emitted_at` (Unix millis). */
  emitted_at: number;
  /**
   * Set on a `wicked.team.ledger.folded` row the unit's gate did NOT read: a `gate.opened
   * {kind:"unit_review"}` for the same ord and attempt names another ledger (`ledger_ref` null,
   * a synthesized ledger). `gate.opened.ledger_ref` is the only authority on what the gate read.
   */
  unused?: true;
};

/**
 * One unit's team state in {@link RunTeamResponse}: the engine's persisted snapshot
 * (`Core.runTeam`; the last five fields are `null` until the unit's attempt folded) plus the
 * unit's bus rows.
 */
export interface RunTeamUnit {
  ord: number;
  /** `null` until the unit dispatched. */
  transport: 'bus' | 'none' | (string & {}) | null;
  reason: string | null;
  /** Where the gate's ledger came from: folded by the supervisor, synthesized by the worker on the final-pass timeout, or local (no bus). */
  ledgerSource: 'folded' | 'synthesized' | 'no_bus' | (string & {}) | null;
  /** The supervisor row the gate read (`"ledger.folded#<ord>:<attempt>"`); `null` for a synthesized or local ledger. */
  ledgerRef: string | null;
  finalPass: 'completed' | 'timed_out' | 'skipped' | 'stream_gap' | (string & {}) | null;
  /** An unresolved HIGH (or an incomplete record) stands without a council YES: the run pauses `team_dispute`. */
  teamPause: boolean | null;
  /** How many findings the attempt's ledger holds. */
  findings: number | null;
  /** The unit's bus rows (`payload.ord` = this ord), every attempt, ordered by `event_id`. Empty when the bus has none. */
  rows: TeamRow[];
  /**
   * The folded ledger the gate read (the `ledger.folded` row `ledgerRef` names), or `null`: not
   * folded yet, synthesized or local (read `UnitEvidence.team` on the evidence route), or the bus
   * no longer has the row (the snapshot fields above still stand).
   */
  ledger: TeamLedger | null;
}

/**
 * `GET /runs/:id/team`. The run's team transport and per-unit team state. A run that is not a team
 * run (free text, a registered def: bug, chat, onboarding, …) answers `teamed: false`,
 * `transport: null` and `units: []` — nothing to render, and no outage.
 */
export interface RunTeamResponse {
  runId: string;
  /** Whether the run is a team run at all. `false` ⇒ `transport` and `reason` are `null`. */
  teamed: boolean;
  /**
   * For a team run: `"bus"`; `"none"` (the teamed run fell back to no team transport: render the
   * "team transport unavailable" banner with `reason`); `"pending"` (not decided yet);
   * `"unavailable"` (this daemon has no bus: the run is paused `team_transport` until the operator
   * answers it). `null` for a run that is not a team run.
   */
  transport: 'bus' | 'none' | 'pending' | 'unavailable' | (string & {}) | null;
  reason: string | null;
  /** The first bus event id of the run's stream. */
  streamFloor: number | null;
  planRev: number | null;
  /** The required fact the run waits on (its event type), if any. */
  pending: string | null;
  /** The run is terminal and its end is on record (a run that is not a team run: its status is terminal). */
  ended: boolean;
  units: RunTeamUnit[];
  /** The run-level rows (`payload.ord` null: `path.*`, `plan.*`), ordered by `event_id`. */
  rows: TeamRow[];
}

/**
 * `POST /runs/:id/plan` body: a plan edit. At a `plan_approval` gate the edit IS the gate answer
 * (the engine proposes, floor-fills and accepts it, or refuses it and re-opens the gate) and the
 * route answers `{ status }`. Anywhere else on a live planned run (running, or paused at another
 * gate) it is a MID-RUN edit (`Core.proposePlan`): `plan.steps` are the steps to ADD, held and
 * applied at the run's next step boundary — its author approved it, so no gate opens — and the
 * route answers {@link PlanProposalResponse}. A mid-run edit carries no `touch` / `override`.
 */
export interface EditPlanBody {
  /** The gate the decision was made on; mismatch 409 `gate_changed`. Ignored for an executing run. */
  ord?: number;
  plan: LaunchPlan;
  /**
   * The caller's id for this edit: the engine's idempotency key for a mid-run edit, so a retried
   * POST carrying the same id proposes once (`duplicate: true`). Omitted ⇒ the daemon mints a
   * fresh UUID for that POST, so an omitted-id retry is a SECOND edit — send one to retry safely.
   * A gate edit is keyed on its gate, not on this id.
   */
  requestId?: string;
}

/** `POST /runs/:id/plan` at a `plan_approval` gate: the run's status after the gate answer. */
export interface EditPlanGateResponse {
  status: SessionStatus;
}

/**
 * `POST /runs/:id/plan` mid-run: the engine's `PlanProposal` (`Core.proposePlan`), what the held
 * edit does to the run — read off the dry run it was validated by, since the author's own edit
 * opens no gate. Refusals (a plan awaiting approval — edit it at the gate —, a started deliver
 * step, a finished or unplanned run, an edit the revision refuses) answer 409 with the engine
 * reason.
 */
export interface PlanProposalResponse {
  /** The `plan.proposed` id the edit is published under. */
  proposal_id: string;
  /** `true`: this `requestId` was already taken — nothing new is held or published. */
  duplicate: boolean;
  /** The floor band of the rev the edit makes (`"40-69"`, …); `null` for a duplicate. */
  band: string | null;
  /** §8.5's high-risk rule on that rev: `true` = the edit moved the run into high risk. `null` for a duplicate. */
  high_risk: boolean | null;
  /** The floor phase types (catalog ids) the edit adds; empty for a duplicate. */
  floor_added: string[];
}

/** `POST /runs/:id/plan`: a gate answer (`status`) or a mid-run proposal (`proposal_id`). */
export type EditPlanResponse = EditPlanGateResponse | PlanProposalResponse;

/** `POST /team/outbox/replay`: the engine's replay of `<state home>/team-outbox.ndjson`. */
export interface TeamOutboxReplayReport {
  /** `[idempotency key, bus event id]` of every fact that reached the bus, in publish order. */
  published: Array<[string, number]>;
  superseded: number;
  invalid: number;
  remaining: number;
  /** `[run id, reason]` per lane that stopped. */
  failures: Array<[string, string]>;
}

/** One phase type of the engine's catalog (`GET /catalog`, `Core.catalog`), in catalog order —
 *  the row studio's phase picker renders. */
export interface CatalogEntry {
  id: string;
  kind: StageKindPhase;
  role: PhaseRole;
  gate: GateSpec;
  gate_type: GateType | null;
  executes_code: boolean;
  /** `"tool"`: a step of this entry supplies its own command (`deliver`); else `"agent"`. */
  executor: 'agent' | 'tool';
  validator_pin: string | null;
  /** The entry carries a validator pin (a step may not remove or swap it). */
  pinned: boolean;
  /** That pin is the evidence floor. */
  evidence_floor: boolean;
  /**
   * The entry declares re-verified evidence: a step of it is an acceptance requirement of the run
   * that contains it (`test`, `domain_coverage`). ABSENT from an engine before the flag (api-types
   * 0.46.0) — the daemon then fails a plan run's acceptance closed rather than guess.
   */
  verified_evidence?: boolean;
  skill_ref: string | null;
  /** The entry's one-line description; `null` when it has none. */
  description: string | null;
  /**
   * (wicked-core#816) The entry's worker pool (`PhaseDef::pool_size()`): the most a plan step of
   * this entry may ask for, since the planner refuses a raise as `pool_raised`; a step may only
   * lower it. The engine always sends it (1 when the entry declares none). ABSENT from an engine
   * before core-ts carries #816: read absent as 1.
   */
  pool?: number;
}

/** `GET /catalog`. */
export interface CatalogResponse {
  entries: CatalogEntry[];
}

/** `POST /plans/preview` body: a draft plan, previewed as the `POST /runs {plan}` launch with the
 *  same fields would decide it. */
export interface PlanPreviewBody {
  plan: LaunchPlan;
  /** Only matters to a preset name, so it does not change a plan's preview. */
  projectId?: string;
  /** The launch's gate mode (`humanConfirm` on `POST /runs`); absent = auto. */
  humanConfirm?: string;
  /** The registered repo the launch would run on: a behavioural `touch` set is scored against its
   *  code graph at the base the launch would start from (read locally, no fetch). An unregistered
   *  repo is a 400. Absent ⇒ the fail-closed score (`graph: "unavailable"`). */
  repoRef?: string;
  /** The launch's delivery (`deliver` on `POST /runs`): `"pr"` hands the engine the launch's
   *  deliver step, so the preview's floor carries `deliver` as the launch's would. Absent or
   *  `"none"` ⇒ no deliver step (a plan launch's own default). */
  deliver?: 'pr' | 'none';
}

/**
 * `POST /plans/preview`: the engine's `PlanPreview` (`Core.previewPlan`) — what the launch would
 * compute (precheck, intent score, floor fill, approval matrix, planning checks), persisting and
 * publishing nothing. A refusal (the launch's own, an unregistered repo) is a 400.
 */
export interface PlanPreviewResponse {
  /** The intent score (§8.2), its deterministic part, one reason per contribution. */
  score: number;
  deterministic: number;
  reasons: string[];
  /** The destructive signal the floor fill reads. */
  destructive: boolean;
  /** The floor band the score lands in (`"40-69"`, `"70-100"`, …). */
  band: string;
  high_risk: boolean;
  /** The floor phase types the plan owes, in order. The steps the floor ADDED are the `steps`
   *  with `added_by: "floor"`. */
  floor: string[];
  /** The floor override as recorded (manual mode only). */
  floor_override: TeamPlanOverride | null;
  /** The floor-filled steps; each carries `added_by`, and `floor_reason` when the floor added it. */
  steps: TeamPlanStep[];
  /** The def the run would plan from (`compose` of `steps`). */
  def: WorkflowDef;
  /** `true` ⇒ the launch would pause at a `plan_approval` gate before its first unit. */
  pauses: boolean;
  pause_reason: 'manual_mode' | 'high_risk' | 'override' | (string & {}) | null;
  /** `"ready"`: the score read the repo's code graph. `"not_needed"`: a docs-only touch set (or no
   *  creator and no touch set). `"unavailable"`: the fail-closed score (no repo, no or a stale
   *  graph — `reasons` says which). `"pending_pa_scope"` (wicked-core#633, DES-TEAMING-002 X1;
   *  api-types 0.47.0): a creator plan with no `touch` set — the launch runs the PA's read-only
   *  `pa-scope` step first and scores the plan from its answer, so `score`, `band` and the floor
   *  shown are the baseline's with `pa-scope` first, NOT the plan's final risk, and `pauses` is
   *  manual mode's alone (an auto-mode launch may still pause once the PA's scope lands high). */
  graph: 'ready' | 'not_needed' | 'unavailable' | 'pending_pa_scope';
}

// ── Standing orders (Studio OS behaviour 10; api-types 0.50.0) ─────────────────────────────────

/**
 * A standing order's structured rule — parsed from plain words by a seat and CONFIRMED by the
 * operator before it is stored. `trigger.phase` is the phase the gate reviews (the reviewed unit's
 * `phase_ref`) or `*`. The invariant: `approve` never answers the deliver gate, a plan approval,
 * an escalation, a failure or a triage gate, and never a finding (the create route refuses a rule
 * that approves `deliver`, `plan_approval` or a finding with a 400 `order_refused`).
 */
export interface StandingOrderRule {
  scope: { kind: 'all' } | { kind: 'project'; projectId: string };
  /** `band` (api-types 0.53.0, optional): the order matches only a run whose accepted plan landed in
   *  that band (`"0-19"`, …); a run with no scored plan never matches a band-scoped order.
   *  `preset` (api-types 0.56.0, optional): only a run launched from that preset (`team_plan.preset`).
   *  `phase: "plan_approval"` with `action: "approve"` is a TRUST RECEIPT (0.56.0): accepted only
   *  with `band: "0-19"`, a `preset` and a `project` scope, and it answers a run's plan gate only
   *  when that open gate itself reports band 0-19 and no high risk. `deliver` is never approvable. */
  trigger: { kind: 'gate'; phase: string; band?: string | undefined; preset?: string | undefined } | { kind: 'finding'; severity: 'high' | 'medium' | '*' };
  action: 'approve' | 'hold' | 'notify';
  activeWhen: 'away' | 'always';
}

export interface StandingOrder {
  id: string;
  /** The operator's own words. */
  text: string;
  rule: StandingOrderRule;
  /** Unix millis. */
  createdAt: number;
}

/** An outbound message a `notify` order wanted sent. Only ever QUEUED — the daemon sends nothing. */
export interface QueuedStandingMessage {
  id: string;
  orderId: string;
  orderText: string;
  runId: string | null;
  text: string;
  /** Unix millis. */
  at: number;
  status: 'queued';
}

/** `GET /standing-orders`, and the answer to `PUT /standing-orders/away`. */
export interface StandingOrdersState {
  away: boolean;
  /** Unix millis the flag turned on; `null` while present. */
  awaySince: number | null;
  orders: StandingOrder[];
  outbox: QueuedStandingMessage[];
}

/** `PUT /standing-orders/away`. */
export interface StandingAwayBody {
  away: boolean;
}

/** `POST /standing-orders/parse` — the plain words one seat reads. */
export interface ParseStandingOrderBody {
  text: string;
}

/** `POST /standing-orders/parse`'s 200: the rule to show back for confirmation. `refused` is set
 *  when storing it would be refused (the invariant), in plain words. A 422 carries the seat's own
 *  `answer` when it could not produce a rule; 409 = no seat can take a turn; 502 = the seat failed. */
export interface ParsedStandingOrder {
  rule: StandingOrderRule;
  seat: string;
  refused?: string;
}

/** `POST /standing-orders` — the confirmed rule. 201 `{ order }`. */
export interface CreateStandingOrderBody {
  text: string;
  rule: StandingOrderRule;
}

// ── Decided-gate history (api-types 0.53.0) ────────────────────────────────────────────────────

/**
 * One decided gate — `GET /gates/decided?since=<unix ms>` (newest first, at most 1000). One row per
 * `gate.decided` audit line, joined to the engine's gate row for the same `(run, ord)` and to the
 * run. What a skin needs for a seat's track record on a step, and for the preview of a proposed
 * standing order (`phase` and `orderApprovable` are the order evaluator's own readings).
 */
export interface DecidedGate {
  runId: string;
  /** The unit the gate paused before; `null` when the decision named none (a plan edit). */
  ord: number | null;
  /** Unix millis. */
  decidedAt: number;
  /** A re-check is not an approval; seat records and order previews must not count it as one. */
  decision: 'approve' | 'request_changes' | 'reject' | 'edit_plan' | 'recheck';
  /** The recorded decision arm, when present on the audit line. */
  action?: string;
  /** Who decided: a person's actor id, or `standing-order:<id>`. */
  actor: string;
  /** A standing order decided it (the actor is `standing-order:<id>`). */
  byOrder: boolean;
  /** The engine's gate kind (`def`, `run_level`, `terminal`, `deliver`, `plan_approval`, …); `null` when unknown. */
  gateKind: string | null;
  /** The phase an order's trigger matches (`intake`, or the reviewed unit's phase); `null` when unknown. */
  phase: string | null;
  projectId: string | null;
  /** The band the run's accepted plan landed in; `null` for an unscored run. */
  band: string | null;
  /** The unit whose work the gate judged (the newest creator before the gate) and its seat; `null` when none. */
  creator: { seat: string; phase: string | null; ord: number } | null;
  /** A standing order could have approved this gate (a phase-review gate of a run that lands no doctrine). */
  orderApprovable: boolean;
  /** (api-types 0.156.0) Answered by voice and confirmed on screen ({@link GateDecision.input}); absent otherwise. */
  input?: 'voice';
}

/** `GET /gates/decided`'s 200. A malformed `since` answers 400. */
export interface DecidedGatesResponse {
  gates: DecidedGate[];
}

// ── Freeze deliveries (api-types 0.55.0) ───────────────────────────────────────────────────────

/**
 * `GET|PUT /deliveries/freeze` — the one switch that holds every deliver gate. While `frozen`, an
 * approve of a gate that would run a deliver unit answers 409 `{code: "deliveries_frozen"}` and
 * `POST /runs/:id/deliver` refuses the same way; the gate stays open, so unfreezing lets the same
 * approve through. A run launched with `deliverGate: "auto"` has no gate and is not held.
 * Audited as `deliveries.frozen {reason?}` / `deliveries.unfrozen`; a restart keeps the freeze.
 */
export interface DeliveryFreezeState {
  frozen: boolean;
  /** ISO time it was turned on; `null` while thawed. */
  since: string | null;
  /** The actor id that turned it on; `null` while thawed. */
  by: string | null;
  reason: string | null;
}

/** `PUT /deliveries/freeze`. `reason` (1–500 chars) is kept only when freezing. */
export interface PutDeliveryFreezeBody {
  frozen: boolean;
  reason?: string;
}

// ── MCP tools registry (DES-MCP-TOOLS-001 §5, §8, slice S2; api-types 0.58.0) ─────────────────

/**
 * How crew reaches an upstream: an MCP server over stdio or streamable HTTP, or a plain REST API
 * wrapped as tools from its OpenAPI document (`rest`, api-types 0.64.0). (api-types 0.175.0,
 * DES-APPS-001 §5.1) `sql` (drivers `postgres`, `mysql`, `sqlite`) and `graphql` are Apps data
 * sources: registered through the same preview/save, but with NO tools — nothing of theirs is ever
 * offered to a governed run. Their preview answers {@link McpPreviewResponse.source} (the catalog).
 */
/** `web` (CS9): the web source, written only by `POST /sources/web/install`; its tools are the data gate's. */
export type McpUpstreamKind = 'mcp-stdio' | 'mcp-http' | 'rest' | 'sql' | 'graphql' | 'toolbox-source' | 'web';

// ── The one registry's entry (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5) ─────────────────────

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.1) A database source as MCP Toolbox for Databases models it: its
 * own source document (`kind: source`, `type`, that type's fields), which the registry stores as the source of
 * truth for `kind: 'toolbox-source'`. Checked against crew's deployment policy for the pinned Toolbox release
 * (v1.15.0) at preview and at save: a field that bypasses the address check (`connectionString`), names a host
 * path, or tunes the driver is a 400 `refused_field`; a field only crew writes (`name`, `queryParams`,
 * `connectTimeout`: the TLS settings, startup parameters and timeouts) a 400 `crew_written_field`; any other
 * unknown field a 400 `unknown_field`. `password` is exactly `"${WICKED_SRC_1}"`, the placeholder naming
 * `auth.ref`'s secret (a value is a 400 `secret_literal`); `${` anywhere else is a 400 `interpolation`.
 */
// A type alias (not an interface) so it is assignable to a plain record: the route takes any object and the
// deployment policy judges each field.
export type ToolboxSourceDocument = {
  kind: 'source';
  /** v1: `postgres` only (any other type is a 400 `unsupported_type`). */
  type: 'postgres';
  /** One host name or IP address. */
  host: string;
  /** Toolbox takes the port as a string, `"1"`-`"65535"`. */
  port: string;
  database: string;
  user: string;
  password?: string;
};

/**
 * (api-types 0.183.0) How crew reads a database source: `native` (crew's own adapter: K1's driver, dialer and
 * read policy; Postgres) or `toolbox` (one Toolbox process per source; a preview is a 501 `runtime_unavailable`
 * on a daemon without the Toolbox runtime).
 */
export type McpSourceRuntime = 'native' | 'toolbox';

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §7.1) What a tool's answer discloses: `rows` (needs a source's
 * "query" switch), `structure` (needs "see"), or `none`. Reviewed at preview, bound to the tool's saved schema
 * hash; `null` = not reviewed, or reviewed against a schema that has since changed. A tool with no class in force
 * is offered to no agent.
 */
export type McpToolDisclosure = 'none' | 'structure' | 'rows';

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §7.1) A data source's agent switches: `see` (on by default),
 * `query` (off by default; needs `see`; turned off again by a descriptor change and by a restore), `projects`
 * (none by default) and `everyProject` (an explicit choice). Set by a human operator only.
 */
export interface McpSourceAgents {
  see: boolean;
  query: boolean;
  projects: string[];
  everyProject: boolean;
}
/**
 * A tool's class, from its own `tools/list` annotations (never from a carrier): `read` when
 * `readOnlyHint` is true; else `destructive` unless `destructiveHint` is false; else `write`. A tool
 * with no annotations, or with neither `readOnlyHint` nor `destructiveHint`, is `write`. An
 * operator's `classOverride` wins.
 */
export type McpToolClass = 'read' | 'write' | 'destructive';
/**
 * `registered`: the schema the operator saved is the one the server lists. `unregistered`: the
 * schema changed, or the server added the tool after the save; it is denied until previewed and
 * saved again. `gone`: the server no longer lists it (kept so old records resolve).
 */
export type McpToolStatus = 'registered' | 'unregistered' | 'gone';
/** `failing` after 3 consecutive failed probes; `never` = no probe has succeeded yet. */
export type McpHealthState = 'ok' | 'failing' | 'never';
/** `none` = the server needs no secret; `missing` = its reference resolves to nothing. */
export type McpAuthState = 'none' | 'set' | 'missing';

/** The spec's tool annotations, only the fields it defines. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * Where a server's secret comes from and where crew injects it. The registry stores this
 * reference only, never a value. `ref` is `keychain:wicked-mcp/<name>` (written by
 * `PUT /mcp/servers/:name/secret`) or `env:<NAME>` (the daemon's env). An `mcp-stdio` server gets
 * the value in env variable `env`; an `mcp-http` or `rest` server in header `header`, after `prefix`.
 */
export interface McpAuthConfig {
  /**
   * The secret reference: `keychain:wicked-mcp/<name>`, `env:<NAME>`, or (api-types 0.206.0, wicked-crew#1500; a GitHub project-management source over
   * `mcp-http` / `mcp-stdio` only) `gh-cli:<github login>` — the GitHub CLI's sign-in for that account. A `gh-cli`
   * reference stores the account name only: crew reads the token from gh at the moment of each call and never keeps
   * it. The account is pinned: crew reads that account's own token (`gh auth token --user <login>`) whichever account
   * is gh's active one, and never switches gh's active account. When gh is not installed, is not signed in as that
   * account or holds no token for it, the call is refused with a named 409 (`gh_not_installed`, `gh_signed_out`,
   * `gh_token_unavailable`) and nothing is sent. A `gh-cli` ref on any other source is a 400 `gh_cli_not_allowed`.
   */
  ref: string;
  env?: string;
  header?: string;
  prefix?: string;
}

/**
 * (api-types 0.174.0, DES-APPS-001 §5.2) The ranges the person confirmed for one server's (or
 * source's) connections. Every connection crew makes to it goes through ONE dialer that resolves
 * the host once, checks EVERY address, connects to the checked address (keeping the name for TLS)
 * and refuses redirects. With nothing confirmed, only global unicast addresses are reached, over
 * TLS. A loopback or private address is reached only when a range here covers it. `0.0.0.0/8`,
 * link-local (`169.254.0.0/16`, which holds `169.254.169.254`), CGNAT (`100.64.0.0/10`),
 * `fd00:ec2::254`, multicast, documentation and reserved ranges are always refused and cannot be
 * confirmed. An IPv4-mapped IPv6 address is judged as its IPv4 address.
 */
export interface McpAddressPolicy {
  /**
   * CIDR ranges wholly inside loopback (`127.0.0.0/8`, `::1/128`) or a private range
   * (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`); at most 16. Anything else is a 400.
   */
  allow: string[];
  /**
   * Plaintext (`http:`) is accepted on a confirmed PRIVATE range. Loopback never needs it; a global
   * address never gets it. `false`/absent = TLS only.
   */
  plaintext?: boolean;
}

/**
 * `POST /mcp/servers/preview`. `mcp-stdio` takes `command` (+ `args`); `mcp-http` takes `url`.
 * `rest` takes `url`, the base URL every call of the API is pinned to (its scheme, host and port,
 * and its path as a prefix), plus its OpenAPI 3 document: `openapiUrl` (fetched by crew) or
 * `openapi` (the document itself, pasted), never both. `operations` picks which operations become
 * tools (by `operationId` or tool name); absent = all of them.
 */
export interface McpServerConfigBody {
  /** 1–63 of `a-z 0-9 _ -`; the `<server>` of the subject `mcp:<server>/<tool>`. */
  name: string;
  /** Every kind but `web`: the web source is written by its install route only (CS9). */
  kind: Exclude<McpUpstreamKind, 'web'>;
  command?: string;
  args?: string[];
  url?: string;
  auth?: McpAuthConfig | null;
  /** `rest` only: where crew fetches the OpenAPI 3 document (JSON or YAML). */
  openapiUrl?: string;
  /** `rest` only: the OpenAPI 3 document itself (instead of `openapiUrl`); at most 1 MB as JSON. */
  openapi?: Record<string, unknown>;
  /** `rest` only: the operations to wrap, by `operationId` or tool name; absent = all. */
  operations?: string[];
  /**
   * (api-types 0.174.0, DES-APPS-001 §5.2) `mcp-http` and `rest` only (a 400 on `mcp-stdio`, a
   * local program outside the dialer): the loopback/private ranges this server's connections may
   * reach. The preview already dials under it, so a preview of a server whose host is loopback or
   * private without a range covering it is a 409 `address_unconfirmed` naming the range to confirm
   * (`address_refused` for an always-refused address, `plaintext_refused` for http where TLS is
   * required). A non-empty `allow`, or
   * `plaintext: true`, is a human operator's only, at the preview and at the save (else 403
   * `address_confirm_human_only`), and the save audits it `mcp.server.address_confirmed`.
   */
  address?: McpAddressPolicy;
  /**
   * (api-types 0.175.0, DES-APPS-001 §5.1) `sql` only: the driver and its connection settings. The
   * password is the secret behind `auth.ref` (`auth` takes only `ref` for `sql`). `sqlite` sources come
   * from `POST /apps/uploads` (a snapshot digest), not from a preview.
   */
  sql?: SqlSourceConfigBody;
  /**
   * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.1) `toolbox-source` only: Toolbox's own source document. Its
   * password is the secret behind `auth.ref` (`auth` takes only `ref`). A `sql` body with Postgres settings is
   * saved as the same document.
   */
  toolbox?: ToolboxSourceDocument;
  /** (api-types 0.183.0) `toolbox-source` only: default `native`. */
  runtime?: McpSourceRuntime;
  /** (api-types 0.183.0) `toolbox-source` only: the TLS choice crew writes the driver's settings from; default `verify-full`. */
  tls?: { mode: 'verify-full' | 'disable'; ca?: string };
  /**
   * (api-types 0.175.0) `sql` only: the views (and materialized views) a read may name, as
   * `schema.view` (MySQL `database.view`). A view not listed is refused by the read policy.
   */
  viewsAllowed?: string[];
  /**
   * The secret VALUE this server's keychain entry will hold (wicked-crew#719). The preview is
   * probed with it and it is held with the preview; `POST /mcp/servers` writes it to the OS store
   * as part of the save, so the secret and the registry row commit together — studio used to write
   * the keychain itself first, and a failure between the two writes left a keychain entry with no
   * server, or a server whose secret never landed. Requires `auth.ref` =
   * `keychain:wicked-mcp/<name>`; `501` when the platform has no OS secret store. It is in no
   * response, log, audit entry or file.
   */
  secret?: string;
  /**
   * (api-types 0.187.0, DES-PM-001 §3) `mcp-http` and `mcp-stdio` only: this server is a project-management
   * system's own MCP server (GitHub's `github-mcp-server`, the Atlassian remote server). Its calls then go through
   * crew's data gate with resource bindings (§3.1), and trackers of it can be linked to projects and repos. A
   * human operator's only, at the preview and at the save (else 403 `pm_source_human_only`). PM-1 registers `github`
   * and `jira`; a re-save of a PM source must name the same system (409 `pm_marker_fixed`).
   */
  pm?: { system: 'github' | 'jira' };
  /**
   * (api-types 0.209.0, wicked-crew#1547) `mcp-stdio` only (a 400 on every other kind): non-secret environment variables for the server's process,
   * at most 16 names (`^[A-Z_][A-Z0-9_]{0,63}$`, compared without case), each value at most 1024 characters.
   * Refused: names that change how the process starts or reaches the network (PATH, HOME, NODE_OPTIONS, LD_*,
   * *_PROXY, GIT_*, NPM_CONFIG_* and the like), the server's own secret variable, a name containing TOKEN,
   * SECRET, PASSWORD, CREDENTIAL, AUTH, API_KEY, ACCESS_KEY or PRIVATE_KEY, and a value shaped like a credential.
   * A refusal names the variable and a reason, never the value. Part of the preview hash.
   * (api-types 0.218.0, crew#1558) The saved names AND values are this server's allowlist, approved by a
   * human operator. Previewing any difference from the saved env (including removals, or setting env on a
   * new server) requires a human operator, else 403 `env_human_only`, before the probe. Absent and empty
   * env are equal. The denylist stays the second line for everyone; {@link McpPreviewResponse.envNames}
   * advises the person approving the allowlist.
   */
  env?: Record<string, string>;
}

/** (api-types 0.187.0, DES-PM-001 §1) The project-management system a registry entry is. PM-1 registers `github` and `jira`. */
export interface McpPmMarker {
  system: PmSystem;
}

/** (api-types 0.187.0) A project-management system. `gitlab` and `ado` are wave PM-2: a registration naming them is a 400 today. */
export type PmSystem = 'github' | 'jira' | 'gitlab' | 'ado';

/**
 * (api-types 0.187.0, DES-PM-001 §3.1) A PM tool's resource binding as crew holds it: crew's binding for the tool
 * (`policy`, e.g. `jira/getJiraIssue@1`), bound to the schema it was reviewed against. In force only while both
 * match: a changed schema, or a new binding-policy version, makes the tool unavailable to agents until a person
 * saves the server again. `null` = crew has no binding for this tool, so no agent may use it.
 */
export interface McpToolBinding {
  policy: string;
  schemaHash: string;
  /** Whether it is in force now (the saved schema is the reviewed one and the policy is crew's current one). */
  inForce: boolean;
}

/**
 * How a `rest` tool turns its arguments into one HTTP request (api-types 0.64.0). The arguments are
 * an ALLOWLIST: an argument that no map names is dropped, never sent (its name is disclosed in the
 * result's `_meta["wicked/rest"].droppedArgs`). The request goes only to the server's base URL: a
 * request that would leave its scheme, host, port or base path, or a redirect to another host, is
 * refused before (or instead of) being followed, and recorded as a `guard_error`.
 */
export interface McpRestMapping {
  method: 'GET' | 'HEAD' | 'OPTIONS' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The OpenAPI path, e.g. `/issues/{id}`; joined onto the base URL's path. */
  pathTemplate: string;
  /** argument → `{variable}` of `pathTemplate`. */
  pathMap: Record<string, string>;
  /** argument → query parameter. */
  queryMap: Record<string, string>;
  /** argument → request header (never the auth header, `Host`, `Cookie` or a hop-by-hop header). */
  headerMap: Record<string, string>;
  /** argument → top-level key of the JSON request body; `null` when the body is one argument or none. */
  bodyMap: Record<string, string> | null;
  /** The argument that is the whole JSON request body; `null` when the body is mapped by key or absent. */
  bodyArg: string | null;
  /** Every argument that is sent: the union of the maps and `bodyArg`. */
  argAllowlist: string[];
  timeoutMs: number;
}

export interface McpHealth {
  state: McpHealthState;
  consecutiveFailures: number;
  checkedAt: string | null;
  /** The last probe's error, with any secret scrubbed out. */
  lastError: string | null;
}

export interface McpTool {
  name: string;
  /** A `rest` tool's request mapping (api-types 0.64.0); `null` for an MCP server's tool. */
  rest?: McpRestMapping | null;
  /** The policy token: `mcp:<server>/<tool>`. */
  subject: string;
  description: string | null;
  annotations: McpToolAnnotations | null;
  inputSchema: Record<string, unknown> | null;
  derivedClass: McpToolClass;
  classOverride: McpToolClass | null;
  /** `classOverride ?? derivedClass`: what a policy sees. */
  class: McpToolClass;
  enabled: boolean;
  status: McpToolStatus;
  /** The saved schema's hash; `null` = never saved. */
  schemaHash: string | null;
  /** The hash the last probe saw. */
  observedSchemaHash: string;
  /** (api-types 0.183.0) The disclosure class in force; `null` = none reviewed for the saved schema. */
  disclosure: McpToolDisclosure | null;
  /** The person's Apps read acceptance is in force for this schema. */
  readAccepted: boolean;
  /** (api-types 0.187.0) PM entries only: the tool's resource binding; `null` = unbound, so unavailable to agents. */
  binding?: McpToolBinding | null;
}

export interface McpServer {
  /**
   * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.1) The entry's immutable id. Estate's source documents, `deps`,
   * grants and records key on it, never on the name: a name removed and registered again is a new id.
   */
  id: string;
  name: string;
  kind: McpUpstreamKind;
  command: string | null;
  args: string[];
  url: string | null;
  auth: McpAuthConfig | null;
  /** (api-types 0.209.0, wicked-crew#1547) `mcp-stdio` only: the non-secret env as saved (see `McpServerConfigBody.env`). Absent when none; never in the agent view. */
  env?: Record<string, string>;
  /** `rest` only (api-types 0.64.0): the OpenAPI URL, `null` when the document was pasted. */
  openapiUrl?: string | null;
  /** `rest` only: the operations that were picked; `null` = all. */
  operations?: string[] | null;
  /** (api-types 0.175.0) `sql` only: driver and connection settings (`ca` shown as whether one is set). */
  sql?: SqlSourceView;
  /** (api-types 0.175.0) `sql` only: views a read may name. */
  viewsAllowed?: string[];
  /**
   * (api-types 0.175.0, DES-APPS-001 §7.4) Postgres `sql` only: the per-source **Allow writes**
   * switch, `false` on every new source. Only a human operator turns it on or off
   * (`PUT /sources/:name/allow-writes`); turning it off withdraws every row-write grant on the
   * source. It is not part of the connection descriptor: reads are unaffected.
   */
  allowWrites?: boolean;
  /**
   * (api-types 0.175.0) `sql`/`graphql`: the sha256 of the source's connection descriptor (driver,
   * host, port, database, login, TLS mode, url, auth header, snapshot, confirmed ranges; never
   * `allowWrites`). Queries, actions and grants bind to it.
   */
  descriptorHash?: string;
  /**
   * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.1, §5.4) A database source stored as its Toolbox document. A
   * `native` one still answers `kind: 'sql'` and `sql` (the read-path projection every existing reader uses).
   * `descriptorVersion` 1 = mapped from a K1 record, hashed with K1's function (locks and grants unchanged);
   * 2 = written by a save, hashed over the canonical execution descriptor.
   */
  runtime?: McpSourceRuntime;
  toolbox?: ToolboxSourceDocument;
  descriptorVersion?: 1 | 2;
  /** The deployment policy the document was checked under, e.g. `postgres/1@toolbox-v1.15.0`. */
  policyVersion?: string;
  /** (api-types 0.183.0) Data sources only: the agent switches (defaults filled in). */
  agents?: McpSourceAgents;
  /** (api-types 0.187.0, DES-PM-001) A project-management system's server: its system. */
  pm?: McpPmMarker;
  /**
   * (api-types 0.187.0) PM entries only: the trackers linked to projects or repos, with their links (read-only
   * here; written only through `POST`/`DELETE /tracker-links`).
   */
  trackers?: TrackerLink[];
  /**
   * (api-types 0.174.0) `mcp-http` and `rest` only: the ranges confirmed for this server's
   * connections. A server saved before 0.174.0 shows what crew re-derived for it: the IP literal or
   * `localhost` it was registered at; a private host NAME is not re-derived, and its calls are
   * refused until it is saved again with a range.
   */
  address?: McpAddressPolicy;
  /**
   * (api-types 0.227.0, wicked-crew#1514) The names this entry was renamed away from, oldest first. Each is retired
   * while the entry exists: no other source may be saved or renamed under it. Absent = never renamed.
   */
  formerNames?: string[];
  /**
   * (api-types 0.227.0, wicked-crew#1514) The keychain account this entry's own secret lives under when that is not its
   * name (the name it had when it was renamed: the secret is never moved). Its own entry is
   * `keychain:wicked-mcp/<keychainAccount ?? name>`. Absent = its name.
   */
  keychainAccount?: string;
  authState: McpAuthState;
  enabled: boolean;
  health: McpHealth;
  registeredAt: string;
  updatedAt: string;
  tools: McpTool[];
  /** Over the tools that are not `gone`. */
  counts: { total: number; enabled: number; registered: number; read: number; write: number; destructive: number };
}

/**
 * A server configured in a seat's own CLI root under the worker home, by name only (never its command, URL or env).
 * No wicked-handed server may be there. Discovery reads only the seats' roots under the worker home, not the daemon
 * user's own CLI config paths (crew#2009: the `'operator'` origin is gone; seats never load those configs).
 */
export interface McpDiscoveredServer {
  name: string;
  cli: string;
  origin: 'worker';
  /** The config file, relative to `<worker home>`. */
  source: string;
  /** Whether a registered server has the same name. */
  managed: boolean;
}

/**
 * `GET /mcp/servers`, for a human actor. (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.2, crew#1310) Any other
 * actor, and `?view=agent`, gets {@link McpServersAgentResponse} instead; so do the answers of a save, a
 * `PATCH /mcp/servers/:name` and a test for a non-human actor.
 */
export interface McpServersResponse {
  servers: McpServer[];
  discovered: McpDiscoveredServer[];
  /** (api-types 0.206.0, wicked-crew#1500) The GitHub CLI on the daemon's machine, so a client can offer `gh-cli:<login>` for a GitHub source. Human view only. */
  ghCli?: McpGhCliState;
}

/**
 * (api-types 0.206.0, wicked-crew#1500) The GitHub CLI's state as `GET /mcp/servers` reports it. `available: false` = gh is not installed or did not answer;
 * `accounts: []` with `available: true` = gh is installed and signed out; `active` = the signed-in account gh uses now
 * (`null` when none, or when it cannot be told). Never carries a token.
 */
export interface McpGhCliState {
  available: boolean;
  accounts: string[];
  active: string | null;
}

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.2) A server as an agent may know it: no host, port, database,
 * login, url, command, arguments, path, address, secret reference or descriptor.
 */
export interface McpServerAgentView {
  id: string;
  name: string;
  kind: McpUpstreamKind;
  enabled: boolean;
  health: { state: McpHealthState };
  /** The tools that are not `gone`. */
  tools: Array<{ name: string; subject: string; class: McpToolClass; disclosure: McpToolDisclosure | null; enabled: boolean; status: McpToolStatus }>;
  /** Data sources only. */
  agents?: { see: boolean; query: boolean };
  /** (api-types 0.187.0) PM entries only. */
  pm?: McpPmMarker;
}

/** (api-types 0.183.0) `GET /mcp/servers?view=agent`, and `GET /mcp/servers` for any non-human actor. */
export interface McpServersAgentResponse {
  view: 'agent';
  servers: McpServerAgentView[];
}

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.5) `GET /mcp/registry/generations` (human operator only). Every
 * write keeps the registry it replaces; the last 10 are kept.
 */
export interface McpRegistryGenerationsResponse {
  /** The generation in force. */
  current: number;
  /** Newest first. */
  generations: Array<{ generation: number; savedAt: string }>;
}

/** (api-types 0.183.0) `POST /mcp/registry/restore`. */
export interface McpRegistryRestoreBody {
  generation: number;
}

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.5) `POST /mcp/registry/restore`'s 200 (human operator only;
 * audited `mcp.registry.restored`). A restore fails closed: every source's "query" switch and Allow writes come
 * back OFF; a server whose secret reference resolves to nothing comes back DISABLED (`secret_missing`); MCP
 * approvals whose tool schema differs from the restored one are withdrawn first (a failed withdrawal refuses the
 * restore, 500 `withdraw_failed`). A generation that is not kept is a 404 `unknown_generation`; one that does not
 * parse, or holds a record crew could not have written, a 409 `generation_unreadable`, and nothing changes. The
 * withdrawal and the commit hold every affected server's lock; when servers keep being registered meanwhile the
 * restore gives up with a 409 `registry_busy`, having changed nothing. The registry in force before the restore is
 * kept as a generation too.
 */
export interface McpRegistryRestoreResponse {
  restored: number;
  /** The generation the restore wrote. */
  generation: number;
  servers: number;
  disabled: Array<{ name: string; code: 'secret_missing' }>;
  queryReset: string[];
  writesReset: string[];
  /** The approval tokens withdrawn first. */
  withdrawnApprovals?: string[];
}

/** The difference between the registered tools and a probe, by tool name. */
export interface McpToolDiff {
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
}

export interface McpPreviewTool {
  name: string;
  /** A `rest` tool's request mapping (api-types 0.64.0); `null` for an MCP server's tool. */
  rest?: McpRestMapping | null;
  subject: string;
  description: string | null;
  annotations: McpToolAnnotations | null;
  inputSchema: Record<string, unknown> | null;
  /** The class the tool will have once saved: `classOverride ?? ` the class its annotations imply. */
  class: McpToolClass;
  /**
   * (api-types 0.111.0) The operator's class override this save keeps: the registered tool's, while
   * its schema is unchanged; `null` for a new or changed tool, or one with no override.
   */
  classOverride: McpToolClass | null;
  schemaHash: string;
  /**
   * (api-types 0.111.0, G1) The switch `POST /mcp/servers` gives this tool when `enabledWrites`
   * does not name it. A `write` or `destructive` tool that is new, or whose schema changed since
   * the last save, is `false`: registered DISABLED until the operator grants it. A tool whose saved
   * schema is unchanged keeps its switch; a new `read` tool is `true`. Enabling a tool is not
   * approving it: `MCP-FIRST-USE` still asks on its first call.
   */
  enabledOnSave: boolean;
  /**
   * (api-types 0.183.0) The disclosure class a save gives the tool when `disclosures` does not name it: its
   * class while its schema is unchanged, crew's own class for a tool of crew's Toolbox configuration, else `null`.
   */
  disclosure: McpToolDisclosure | null;
  /** The person's Apps read acceptance is in force for this schema. */
  readAccepted: boolean;
  /** (api-types 0.187.0) PM entries only: the binding a save gives the tool; `null` = crew has none, so agents never get it. */
  binding?: { policy: string } | null;
}

/** Addresses still needing the person's confirmation; suggestions correspond in the same order. */
export interface AddressConfirmationDetail {
  addresses?: Array<{ address: string; class: 'loopback' | 'private' }>;
  suggest?: string[];
}

/** A connector route's refusal, including the preview's 409 `address_unconfirmed`. */
export interface McpErrorBody extends AddressConfirmationDetail {
  error: string;
  code: string;
}

/**
 * `POST /mcp/servers/preview`'s 200. Save it with `POST /mcp/servers {previewHash}` before
 * `expiresAt`. `diff` compares with the registered server of the same name, `null` when none.
 * A server that does not answer is a 502 `probe_failed`.
 */
export interface McpPreviewResponse {
  previewHash: string;
  expiresAt: string;
  /**
   * (api-types 0.218.0, crew#1558) Non-empty `mcp-stdio` env only, sorted by name and shown only in
   * the full human operator view. Advice for approving the per-server allowlist; no values here.
   * The gates are the person's approval of names and values and the denylist, not this class.
   */
  envNames?: McpEnvName[];
  server: {
    name: string;
    kind: McpUpstreamKind;
    command: string | null;
    args: string[];
    url: string | null;
    auth: McpAuthConfig | null;
    openapiUrl?: string | null;
    operations?: string[] | null;
    /** (api-types 0.174.0) `mcp-http` and `rest` only: the ranges this preview dialled under. */
    address?: McpAddressPolicy;
    /** (api-types 0.175.0) `sql` only. */
    sql?: SqlSourceView;
    viewsAllowed?: string[];
    /** (api-types 0.183.0) A database source: the Toolbox document the save will store. */
    runtime?: McpSourceRuntime;
    toolbox?: ToolboxSourceDocument;
    descriptorVersion?: 1 | 2;
    policyVersion?: string;
    /** (api-types 0.209.0, wicked-crew#1547, chat-extend CX1) `mcp-stdio` only: the non-secret env this preview would save; `configView` returns it. */
    env?: Record<string, string>;
  };
  /**
   * (api-types 0.175.0, DES-APPS-001 §5.1) `sql`/`graphql` only: what the describe found —
   * structure, never a value from a row — and, for Postgres, the login's privilege report.
   */
  source?: { catalog: SourceCatalog; privileges?: SourcePrivilegeReport };
  serverInfo: { name: string; version: string } | null;
  tools: McpPreviewTool[];
  diff: McpToolDiff | null;
  /** `rest` only (api-types 0.64.0): operations that could not be wrapped, each with why. */
  skipped?: string[];
  /**
   * `rest` only (api-types 0.112.0, G2): where the tools' calls would go, checked against the
   * document's `servers`. When `confirmRequired`, `POST /mcp/servers` needs `allowOrigin` set to
   * exactly `egress.origin`.
   */
  egress?: McpRestEgress;
  /**
   * Each tool's decision per phase role × seat × mode under the current policies and approvals,
   * judged as if this preview were saved now (api-types 0.63.0); see `withdrawOnSave`. `null` when
   * the engine cannot preview.
   */
  policies?: McpPolicyPreviewResponse | null;
}

/** (api-types 0.218.0) Advice for the human approving env: runtime controls can affect startup, code loading, package resolution or network trust. Not an authorization gate. */
export type McpEnvWarningClass = 'runtime_control' | 'app_setting';

/** (api-types 0.218.0) A name in the proposed per-server env allowlist, with advice for its human approver. */
export interface McpEnvName {
  name: string;
  class: McpEnvWarningClass;
}

/**
 * `POST /mcp/servers`. No `previewHash`, or one that is unknown or expired, is a 409.
 * (api-types 0.218.0, crew#1558) A held stdio preview whose env names or values differ from the
 * currently saved server's allowlist requires a human operator, else 403 `env_human_only`, before
 * any approval is withdrawn or anything is saved. This includes removals and a new server's env;
 * absent and empty env are equal. See {@link McpServerConfigBody.env}.
 */
export interface SaveMcpServerBody {
  previewHash?: string;
  /**
   * (api-types 0.111.0, G1) The operator's write grant: names of this preview's `write` or
   * `destructive` tools to register ENABLED. Every other write tool that is new or changed is
   * registered disabled (`McpPreviewTool.enabledOnSave`). A name the preview does not list is a 400
   * `unknown_tool`; a tool that would not be a write once saved (its annotations, or a class override
   * that survives an unchanged schema) a 400 `not_a_write_tool`. Both are refused before any approval
   * is withdrawn and leave the preview usable. A grant from anyone but a human
   * operator a 403 `write_grant_human_only`. Each grant is audited `mcp.tool.write_granted`.
   */
  enabledWrites?: string[];
  /**
   * (api-types 0.112.0, G2) The operator naming the exact origin a `rest` server's calls go to
   * (`McpPreviewResponse.egress.origin`). Required when the preview's `egress.confirmRequired`
   * (the base URL matches none of the document's `servers`; since 0.174.0 a loopback or private
   * host is confirmed as a range in the config's `address` instead); without it, or with any other value, the save is a 409 `egress_unconfirmed`. It is
   * remembered with the server, so re-saving over the same origin does not ask again. Human
   * operator only (403 `egress_confirm_human_only`); audited `mcp.server.egress_confirmed`. A 400
   * `egress_not_rest` for a server that is not `rest`.
   */
  allowOrigin?: string;
  /**
   * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.1) The operator's review of what each tool discloses, by tool
   * name (`McpPreviewTool.disclosure` is what a tool not named here gets). A name the preview does not list is a
   * 400 `unknown_tool`. Human operator only (403 `disclosure_review_human_only`); audited
   * `mcp.tool.disclosure_reviewed`.
   */
  disclosures?: Record<string, McpToolDisclosure>;
  /**
   * Accept these preview tool names as Apps reads, bound to their schema hashes. Human operator only
   * (403 `read_accept_human_only`); a name outside the preview's effective reads is 409 `not_a_read`.
   * Audited `mcp.tool.read_accepted`. Unlisted tools keep acceptance only for an unchanged schema.
   */
  acceptedReads?: string[];
}

/**
 * (api-types 0.112.0, G2, DES-data-connectors §3) A `rest` server's egress as its preview found it.
 * A REST tool's schema hash also covers `{origin, basePath, auth header}`, so a changed target
 * re-registers its tools and withdraws their approvals.
 */
export interface McpRestEgress {
  /** The base URL's origin (`https://api.example.com`): the exact string `allowOrigin` names. */
  origin: string;
  /** The base URL's path, no trailing slash (`""` at the root). */
  basePath: string;
  /**
   * The document's `servers` crew could resolve, as absolute URLs (`{variable}` = its default; a
   * relative URL resolves against `openapiUrl`). No `servers` means `/`, per OpenAPI 3.
   */
  servers: string[];
  /** The origin is one server's and the base path is that server's path or under it. */
  matches: boolean;
  /**
   * The host is a loopback or private address (since api-types 0.174.0 always one the preview's
   * `address` confirmed: an unconfirmed one fails the preview, and an always-refused one, like
   * link-local or CGNAT, can never be confirmed).
   */
  privateAddress: boolean;
  /**
   * Since api-types 0.174.0 always `true`: a host that does not resolve fails the preview, because
   * the dialer cannot check where it goes.
   */
  resolved: boolean;
  /**
   * `!matches`, unless this origin was already confirmed for this server by an earlier save: the
   * save needs `allowOrigin`. (Before api-types 0.174.0 a private or unresolved host needed it too;
   * addresses are now confirmed as ranges, in the config's `address`.)
   */
  confirmRequired: boolean;
}

/** `PATCH /mcp/servers/:name`. */
export interface PatchMcpServerBody {
  enabled: boolean;
}

/**
 * (api-types 0.227.0, wicked-crew#1514) `POST /mcp/servers/:name/rename`: a human operator's only. Answers the renamed
 * {@link McpServer}. The entry keeps its id, secret reference, tools, switches, grants, agents and links; its old name
 * is retired (in `formerNames`) while it exists. Apps' row-write grants on the old name are withdrawn once the rename
 * lands (an app that names it needs a new grant; wicked-crew#1906): a failure is audited, and the grants it leaves name no
 * source and go before any source takes that name again. Grants an earlier holder left on the new name are withdrawn
 * once the rename's checks and rules allow it, before it lands (a refused rename changes no grant). Removing the entry later withdraws every name's approvals. Refusals (409, `{error, code, ...}`): `apps_bound` with
 * `apps: Array<{slug, name}>` (the apps that use the source; send the same slugs in `apps` to rename anyway),
 * `name_taken`, `name_retired`, `name_unchanged`, `reserved_name`, `not_renamable`, and `rules_differ` with
 * `subjects: string[]` (tools the engine would judge more loosely under the new name) and/or `rules: string[]`
 * (rules whose `trigger.contains` may tell the two names apart: some match of it can take in a character of either name
 * where an MCP call's or result's context carries it; the error says which name each can match, or that crew could not
 * judge the trigger, and names the rules to change first when one matches the current name, or says the name stays
 * when that rule ships with crew, as core seeds it from a pack under its own id; wicked-crew#1905, #1906). 403
 * `rename_human_only` for any other actor;
 * 500 `rules_unrestored` with `rules` when a refused rename's copied rules could not be put back (they still name the new
 * name), or `withdraw_failed` when grants left on the new name could not be withdrawn (nothing was renamed);
 * 501 `mcp_preview_unsupported` when the engine cannot judge the rules; 502 `preview_failed` when it answered no
 * judgement, or `renamed_unread` when the rename landed but its record could not be read back (read the list again). A
 * restore of a generation that would undo a rename is refused 409 `restore_crosses_rename`.
 */
export interface RenameMcpServerBody {
  to: string;
  /** The slugs of the apps the `apps_bound` answer listed: the person saw them and renames anyway. */
  apps?: string[];
}

/**
 * `PATCH /mcp/tools/:subject` (subject URL-encoded). At least one field. (G1) A patch that leaves
 * the tool enabled AND a write (by its annotations, or its class after the patch) when it was not
 * both before is a write grant: turning a write on, or re-classing an enabled read as a write. A
 * grant is a human operator's only (else 403 `write_grant_human_only`) and is audited
 * `mcp.tool.write_granted`. Turning a tool off, and enabling a read, need no grant.
 */
export interface PatchMcpToolBody {
  enabled?: boolean;
  classOverride?: McpToolClass | null;
  /**
   * (api-types 0.183.0) Review what the tool discloses, against its saved schema (409 `not_registered` when the
   * schema changed since the save). Setting a class is a human operator's only (403
   * `disclosure_review_human_only`), audited `mcp.tool.disclosure_reviewed`; `null` clears it (the tool is then
   * offered to no agent).
   */
  disclosure?: McpToolDisclosure | null;
  /**
   * Accept the saved schema as an Apps read, or withdraw that acceptance. Both are human operator only
   * (403 `read_accept_human_only`), audited `mcp.tool.read_accepted` / `mcp.tool.read_withdrawn`.
   * Acceptance requires an effective read (409 `not_a_read`) and a registered schema (409 `not_registered`).
   */
  readAccepted?: boolean;
  /**
   * (crew#1788) The saved schema the person saw: the row's {@link McpTool.schemaHash} (64 lowercase hex). When set, a
   * patch against any other saved schema (another save landed since the row was drawn) is refused 409
   * `schema_changed` and changes nothing; read the tool again and show the new schema. Send it with `readAccepted` and
   * `disclosure`, so the acceptance or review binds to what was reviewed.
   */
  expectedSchemaHash?: string;
}

/**
 * (api-types 0.183.0, DES-KNOWLEDGE-DATA-001 §5.2) `POST /mcp/servers/:name/test`'s 200 for a NON-HUMAN actor: the
 * server as the agent-safe projection, and `error` reduced to `"the probe failed"` (a probe's words can name the host).
 * A save and `PATCH /mcp/servers/:name` likewise answer an {@link McpServerAgentView} to a non-human actor.
 */
export interface McpServerTestAgentResponse {
  ok: boolean;
  error: string | null;
  diff: McpToolDiff | null;
  server: McpServerAgentView;
}

/** `POST /mcp/servers/:name/test`'s 200: a failed probe is `ok: false` and counts toward `failing`. */
export interface McpServerTestResponse {
  ok: boolean;
  error: string | null;
  /** `null` when the probe failed. */
  diff: McpToolDiff | null;
  server: McpServer;
}

/** `PUT /mcp/servers/:name/secret`: one line, 8–8192 characters. */
export interface PutMcpSecretBody {
  value: string;
}

/** The value is never echoed; `ref` goes into the server's `auth.ref`. 501 = no OS secret store. */
export interface McpSecretResponse {
  ref: string;
  set: true;
}

// ── MCP broker call path (DES-MCP-TOOLS-001 §6, §8 `POST /mcp/call`; slice S3) ─────────────────

/** `POST /mcp/call`: what the garden shim sends. `token` is the worker's `WICKED_MCP_TOKEN`. */
export interface McpCallBody {
  token: string;
  /**
   * `mcp:<server>/<tool>`. The server name `estate` is reserved (wicked-core#1018): `mcp:estate/<tool>`
   * is the estate relay, a container seat's way to its run's estate (the read-only graph, memory,
   * knowledge and rules lookups, and `proposal.submit`), scoped by the daemon to the token's run.
   * (api-types 0.208.0, wicked-crew#1532) `apps` is also reserved: `mcp:apps/check` is crew's advisory self-check for an app turn's build step.
   */
  subject: string;
  /** The tool's arguments (a JSON object); absent = `{}`. */
  args?: Record<string, unknown>;
}

/** How a brokered call ended. Every outcome but `ok` means the result was not handed back. */
export type McpCallOutcome =
  /** The call ran; `result` is the scrubbed upstream result (it may itself be a tool error, `isError`). */
  | 'ok'
  /** Refused by a policy or an engine gate before anything ran (403). The worker continues. */
  | 'denied'
  /** Waits for the operator's approval (first use of a server, or the run's mode) (409). */
  | 'pending_approval'
  /** The call ran, but the output policy withheld its result (403). */
  | 'withheld'
  /** The unit's call budget is spent (429). */
  | 'budget_exhausted'
  /** The tool failed 5 times in a row and is refused for 60 s (503). */
  | 'breaker_open'
  /** The upstream failed (502) or timed out (504). */
  | 'upstream_error'
  /**
   * The call could not be judged, scrubbed or recorded, or (a `rest` tool) its request would have
   * left the API's pinned host (`status.errorClass` `rest_host_escape`): refused, fail closed (500).
   */
  | 'guard_error';

/** Who decided a call: an engine gate (`engine:mcp-*`), a steering rule, or the broker itself. */
export type McpDecisionBy = string;

/** `POST /mcp/call`'s answer, on every status. Never carries a secret; `result` only on `ok`. */
export interface McpCallResponse {
  outcome: McpCallOutcome;
  subject: string;
  /** The call record's span id (`GET /mcp/usage` and the run's Governance panel resolve it). */
  callId: string | null;
  /**
   * The scrubbed `tools/call` result — only when `outcome` is `ok`. For `mcp:estate/<tool>`, a
   * JSON-RPC error estate answered (e.g. `-32602`, fix the arguments) is a tool error that keeps
   * its code: `{ content, isError: true, rpcError: { code, message } }`.
   */
  result?: Record<string, unknown>;
  /** The rules or gates that decided (deny, ask, withheld). */
  ruleIds: string[];
  /** Why the result is not handed back; absent on `ok`. */
  reason?: string;
  /** What the worker can do instead. */
  remedy?: string;
  /** `pending_approval` only: the subject the operator is asked to approve. */
  pending_approval?: string;
  /** `denied` / `withheld`: the call was refused (the unit continues). */
  denied?: true;
}

export type McpCallDecision = 'allow' | 'ask' | 'deny' | 'guard_error';

/**
 * One call record (`<state home>/mcp/calls.ndjson`), OTel span shaped. Arguments and results are
 * NEVER captured: only the subject, the decision, timings and the byte count.
 */
export interface McpCallRecord {
  /** The run id, or `null` when the token resolved to no unit (a guard error before judging). */
  traceId: string | null;
  spanId: string;
  /** The unit, `<ord>:<attempt>`; `null` with `traceId`. */
  parentSpanId: string | null;
  name: 'mcp.tool.call';
  start: string;
  end: string;
  ms: number;
  status: { code: 'ok' | 'error'; errorClass: string | null };
  decision: { decision: McpCallDecision; by: McpDecisionBy; ruleIds: string[]; claimId: string | null };
  outcome: McpCallOutcome;
  attrs: {
    'mcp.subject': string;
    'mcp.class': McpToolClass | null;
    'mcp.kind': McpUpstreamKind | null;
    'wicked.seat': string | null;
    'wicked.phase': string | null;
    'wicked.carrier': 'shim';
    'bytes.out': number;
    retries: number;
    /**
     * (crew#1442) `mcp:estate/<tool>` knowledge reads: how many records (recalled items, graph nodes and edges) the
     * relay's release re-check left out of the answer, as outside what the step may see. When the run has a source
     * pick, `decision.ruleIds` also names `crew:source-pick`. Carried on the call's record whatever its outcome (an
     * answer, or a later refusal such as the result bound). Absent = no record was left out; an answer withheld whole
     * (outcome `withheld`, `estate:visible`) has no count.
     */
    'estate.withheld'?: number;
  };
}

/** The `/ws` frame each call record rides (additive CoreEvent contract: skins that don't know it ignore it). */
export interface McpCallCompletedFrame {
  type: 'mcpCallCompleted';
  record: McpCallRecord;
}

// ── The unit's tool list (DES-MCP-TOOLS-001 §8, slice S4; api-types 0.65.0) ─────────────────────

/**
 * `POST /mcp/tools`: what the garden shim's `list` sends. The token travels in the body, never the
 * query string, so it stays out of request logs.
 */
export interface McpToolsBody {
  token: string;
}

/** One tool the token's unit may try, judged now with no arguments. A certain deny is left out. */
export interface McpVisibleTool {
  /** `mcp:<server>/<tool>`. */
  subject: string;
  class: McpToolClass;
  /** `allow` = a call runs; `ask` = it waits for the operator's approval. */
  decision: 'allow' | 'ask';
  ruleIds: string[];
  /** Why a call would ask. */
  reason?: string;
  /** The tool's description, from the server's `tools/list`. */
  description: string | null;
  /** The tool's argument JSON schema, from `tools/list`. */
  inputSchema: Record<string, unknown> | null;
}

/** `POST /mcp/tools`'s answer: the unit the token is bound to and its tools. */
export interface McpToolsResponse {
  unit: { runId: string; ord: number; attempt: number; phase: string; seat: string };
  tools: McpVisibleTool[];
}

// ── MCP policies: the preview matrix and approvals (DES-MCP-TOOLS-001 §4.5, §4.7, §8, slice S6; api-types 0.63.0) ──

/** A policy decision: `ask` = the call waits for the operator's approval (it does not run). */
export type McpDecision = 'allow' | 'ask' | 'deny';
/**
 * The phase role a matrix row stands for: `creator` = a creator phase with full write posture;
 * `evaluator` = an evaluator phase (read-only); `recon` = a neutral phase with a read-only posture.
 */
export type McpPhaseRole = 'creator' | 'evaluator' | 'recon';
/** The run's mode (studio's launch autonomy): Gate every step / Gate by risk / Auto. */
export type McpRunMode = 'ask' | 'balanced' | 'autonomous';

/** One matrix cell: what a call from a unit of this shape would get now. Nothing is recorded. */
export interface McpPolicyCell {
  role: McpPhaseRole;
  seat: string;
  mode: McpRunMode;
  phaseId?: string;
  decision: McpDecision;
  /** The class the engine judged (the tool's override, else its annotations; none = `write`). */
  class: McpToolClass;
  /** The rules that decided: `engine:*` gates first, then steering rule ids (each a Steering row). */
  ruleIds: string[];
  obligations: string[];
  reason: string | null;
}

/** Whether a tool is approved in each ledger, and by which token (`server` = `mcp:<server>`). */
export interface McpApprovalState {
  /** `MCP-FIRST-USE`: the first use of a server asks in every mode until approved. */
  firstUse: 'server' | 'tool' | null;
  /** `MCP-POSTURE-WRITE`: in balanced mode a write asks until approved. */
  write: 'server' | 'tool' | null;
}

export interface McpPolicyPreviewTool {
  subject: string;
  server: string;
  tool: string;
  class: McpToolClass;
  status: McpToolStatus;
  /** The server and the tool are both enabled. */
  enabled: boolean;
  /** What the broker sends the engine: enabled and `registered`; otherwise D-5 denies it. */
  registered: boolean;
  approval: McpApprovalState;
  /** One per role × seat × mode, in `roles`, `seats`, `modes` order. */
  cells: McpPolicyCell[];
}

/** `POST /mcp/policies/preview`. Every field narrows; none = every tool, role, seat and mode. */
export interface McpPolicyPreviewBody {
  /** One tool: `mcp:<server>/<tool>`. */
  subject?: string;
  server?: string;
  phaseRole?: McpPhaseRole;
  seat?: string;
  mode?: McpRunMode;
  /** A workflow phase id a policy may name (`review`, `build`, ...). */
  phaseId?: string;
}

/** `POST /mcp/policies/preview`'s 200, and `McpPreviewResponse.policies`. */
export interface McpPolicyPreviewResponse {
  roles: McpPhaseRole[];
  seats: string[];
  modes: McpRunMode[];
  phaseId: string | null;
  /**
   * Server previews only (`[]` elsewhere): the approvals saving this preview withdraws, because a
   * saved tool's schema changed. The cells are judged under the CURRENT approvals, so a tool listed
   * here (or every tool, when `mcp:<server>` is listed) asks again after the save.
   */
  withdrawOnSave: string[];
  tools: McpPolicyPreviewTool[];
}

/** An approved subject and the ledgers that hold it. */
export interface McpApproval {
  subject: string;
  scope: 'server' | 'tool';
  firstUse: boolean;
  write: boolean;
}

/** A registered, enabled tool that would ask in balanced mode, and why. */
export interface McpPendingApproval {
  subject: string;
  server: string;
  tool: string;
  class: McpToolClass;
  needs: Array<'first-use' | 'write'>;
}

export interface McpLedgerState {
  id: string;
  /** `false` = the mcp-defaults pack was not seeded; approvals are refused (503). */
  present: boolean;
  /** A retired first-use ledger still asks: the engine reads it either way. */
  retired: boolean;
}

/** `GET /mcp/approvals`. */
export interface McpApprovalsResponse {
  approved: McpApproval[];
  pending: McpPendingApproval[];
  ledgers: { firstUse: McpLedgerState; write: McpLedgerState };
}

/**
 * `POST /mcp/approvals`, an audited edit of the ledger rules' `excludes`. `mcp:<server>` approves
 * the server's FIRST USE (`MCP-FIRST-USE`); its write tools still ask in balanced mode.
 * `mcp:<server>/<tool>` approves that tool's first use and its writes (`MCP-POSTURE-WRITE` too).
 * An approval never lifts an engine gate or an explicit deny rule.
 */
export interface McpApprovalBody {
  subject: string;
}

/** `POST /mcp/approvals` and `DELETE /mcp/approvals/:subject`: the ledger rules the edit changed. */
export interface McpApprovalResponse {
  subject: string;
  approved: boolean;
  rulesChanged: string[];
}

// ── MCP usage: the fold over the call records (DES-MCP-TOOLS-001 §7 Usage, §8 `GET /mcp/usage`; slice S7; api-types 0.66.0) ──

/** Every call record in a window, split by the broker's decision. */
export interface McpDecisionCounts {
  allow: number;
  ask: number;
  deny: number;
  guard_error: number;
}

/**
 * The numbers a set of call records folds to. `ran` counts the calls the broker let through
 * (`decision: allow`); the error rate and the latency percentiles are over those calls only, since
 * a denied or asked call never reached an upstream. Percentiles are nearest-rank: the value at
 * position `ceil(q * n)` of the sorted durations. `null` = no call ran.
 */
export interface McpUsageStats {
  calls: number;
  decisions: McpDecisionCounts;
  ran: number;
  /** Ran calls whose status is `error` (an upstream failure or a tool error, `isError`). */
  errors: number;
  errorRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

/** One tool's row of the per-tool table. */
export interface McpUsageTool extends McpUsageStats {
  subject: string;
  server: string;
  tool: string;
  /** The class the engine judged on the newest record; `null` = never judged (a guard error). */
  class: McpToolClass | null;
  /** The seats that called it, sorted. */
  seats: string[];
  lastCall: string;
}

/** One server's totals: its row's "last used" and "calls over the window". */
export interface McpUsageServer {
  server: string;
  calls: number;
  decisions: McpDecisionCounts;
  lastCall: string;
}

/** The drill-down: one tool × seat × run. `runId: null` = calls the broker refused before judging. */
export interface McpUsageRun {
  subject: string;
  seat: string | null;
  runId: string | null;
  calls: number;
  decisions: McpDecisionCounts;
  /** Ran calls whose status is `error`, as in {@link McpUsageStats}. */
  errors: number;
  lastCall: string;
}

/**
 * A tool chain: `from` then `to`, two consecutive calls of one unit attempt (by start time), with
 * different subjects. `count` = how often; `runs` = in how many runs.
 */
export interface McpUsageChain {
  from: string;
  to: string;
  count: number;
  runs: number;
}

/** One UTC day the window touches (its first day is partial), days with no calls included. */
export interface McpUsageDay {
  day: string;
  calls: number;
  decisions: McpDecisionCounts;
}

/**
 * `GET /mcp/usage?days&subject&seat&decision`. `days` is 1-30 (default 7); the window is the last
 * `days` × 24 h. Every filter narrows every section, except `chains`: a chain is folded from the
 * unit's calls under the seat and decision filters, then kept when either end is `subject`.
 * Records older than 30 days are folded into `calls-daily.ndjson` and are not in any window.
 */
export interface McpUsageResponse {
  days: number;
  since: string;
  until: string;
  filters: { subject: string | null; seat: string | null; decision: McpCallDecision | null };
  totals: McpUsageStats;
  /** Most calls first, then by subject. */
  tools: McpUsageTool[];
  /** Most calls first, then by name. */
  servers: McpUsageServer[];
  /** Newest first, at most 200. */
  runs: McpUsageRun[];
  /** Most frequent first, at most 20. */
  chains: McpUsageChain[];
  /** Oldest first. */
  daily: McpUsageDay[];
  /** The seats seen in the window before any filter (the seat filter's options), sorted. */
  seats: string[];
  /** Lines of `calls.ndjson` that did not parse as a call record. */
  skipped: number;
}

// ── Apps data sources (DES-APPS-001 §5, §7.4, §7.5; api-types 0.175.0) ───────────────────────────

/** `McpServerConfigBody.sql`: a network SQL source's settings. Secrets go in `auth.ref` only. */
export interface SqlSourceConfigBody {
  driver: 'postgres' | 'mysql';
  host: string;
  /** Default 5432 (Postgres), 3306 (MySQL). */
  port?: number;
  database: string;
  /** The login. A read-only login is recommended; the privilege report says when it is not one. */
  user: string;
  /**
   * `verify-full` (default; Postgres verify-full, MySQL VERIFY_IDENTITY: the certificate and the
   * host name are verified). `disable` only to loopback, or a private range confirmed as plaintext
   * in `address` (else the preview is a 409 `plaintext_refused`).
   */
  tls?: 'verify-full' | 'disable';
  /** A CA certificate (PEM) when the server's is not signed by a public root. */
  ca?: string;
}

/** A `sql` source's settings as answered (the CA as whether one is set). */
export interface SqlSourceView {
  driver: 'postgres' | 'mysql' | 'sqlite';
  host: string | null;
  port: number | null;
  database: string | null;
  user: string | null;
  tls: 'verify-full' | 'disable';
  ca: boolean;
  /** `sqlite`: the snapshot's sha256. */
  snapshot: string | null;
}

/** How a relation may be read: base tables; views only by name (`viewsAllowed`); foreign tables never. */
export type SourceRelationKind = 'table' | 'partitioned' | 'view' | 'matview' | 'foreign';

export interface SourceCatalogColumn {
  name: string;
  /** The source's own type text (`integer`, `character varying(80)`, `support.priority`). */
  type: string;
  nullable: boolean;
  /** Enum literals the schema declares (Postgres enum, MySQL ENUM). Never a value read from a row. */
  enumValues?: string[];
}

export interface SourceCatalogRelation {
  /** Postgres schema, MySQL database; `null` for SQLite. */
  schema: string | null;
  name: string;
  kind: SourceRelationKind;
  /** The planner's estimate (SQLite: the snapshot's exact count); `null` = unknown. */
  rowEstimate: number | null;
  columns: SourceCatalogColumn[];
  primaryKey: string[];
  foreignKeys: Array<{ name: string; columns: string[]; references: { schema: string | null; table: string; columns: string[] } }>;
  /** Postgres: row security enabled or forced. */
  rowSecurity?: boolean;
  /** (api-types 0.176.0) Postgres: row security FORCED (it applies to the table's owner too). */
  rowSecurityForced?: boolean;
}

/** A `sql` source's catalog: structure only. */
export interface SqlSourceCatalog {
  dialect: 'postgres' | 'mysql' | 'sqlite';
  database: string | null;
  relations: SourceCatalogRelation[];
  describedAt: string;
}

/** A `graphql` source's catalog: root fields and declared enums (from introspection). */
export interface GraphqlSourceCatalog {
  queries: Array<{ name: string; type: string; args: Array<{ name: string; type: string }> }>;
  mutations: Array<{ name: string; type: string; args: Array<{ name: string; type: string }> }>;
  enums: Array<{ name: string; values: string[] }>;
  describedAt: string;
}

export type SourceCatalog = SqlSourceCatalog | GraphqlSourceCatalog;

/** One declared Postgres row write, as the privilege report and the safety check take it (DES §7.4). */
export interface SourceRowWrite {
  schema: string;
  table: string;
  op: 'insert' | 'update' | 'delete';
  /** The columns the write sets (an insert: every column of the table). */
  set: string[];
  /** Every primary-key column. */
  key: string[];
}

/**
 * The Postgres privilege report (DES §5.1 "Test", §7.4 "the writer login"): what the login can read
 * and change, whether it is read-only, and per declared row write the EXACT `GRANT` statements still
 * missing: `USAGE` on the schema, table-level `SELECT` (the returned row type reads the whole row;
 * it covers the key and written columns), table-level `UPDATE` for every row write (the lock needs
 * it), and `INSERT` or `DELETE` for those operations.
 */
export interface SourcePrivilegeReport {
  login: string;
  superuser: boolean;
  /**
   * Not a superuser, and no INSERT/UPDATE/DELETE/TRUNCATE (table or column level) on any visible
   * table, view (an updatable view writes its table) or foreign table, nor UPDATE or USAGE
   * (`nextval`) on a sequence.
   */
  readOnly: boolean;
  tables: Array<{ schema: string; table: string; select: boolean; selectSomeColumns: boolean; insert: boolean; update: boolean; delete: boolean }>;
  writes: Array<{ write: SourceRowWrite; missing: string[] }>;
}

/** `GET /sources/:name/catalog`, `POST /sources/:name/describe` (re-describe now). */
export interface SourceCatalogResponse {
  name: string;
  kind: 'sql' | 'graphql' | 'crew';
  catalog: SourceCatalog | CrewSourceCatalog;
  privileges?: SourcePrivilegeReport;
  descriptorHash: string | null;
}

/** `POST /sources/:name/privileges`. */
export interface SourcePrivilegesBody {
  writes?: SourceRowWrite[];
}

/** `POST /sources/:name/check` — the per-kind source check: policy, then prepare/describe, never execute. */
export interface SourceCheckBody {
  /** SQL text (Postgres `$1…`, MySQL and SQLite `?`), or a GraphQL document. */
  text: string;
}

export type SourceCheckResponse =
  | { ok: true; columns: Array<{ name: string; type: string }>; params: string[]; relations: string[] }
  | {
      ok: false;
      /**
       * Why the query was refused. Two kinds of class:
       *
       * - The read policy, before anything reaches the source: `not_select`, `function`, `cast`,
       *   `operator`, `relation`, `view`, `unqualified`, `qualified_name`, `column`, `recursive`,
       *   `locking`, `into`, `statements`, `lexical`, `syntax` (NATURAL JOIN among them), `parse`,
       *   `params`, `too_long`; GraphQL `operations`, `not_query`, `invalid`, `schema` (the described
       *   schema does not validate: describe the source again).
       * - The source, after crew connected and asked it to prepare the text (never to execute it):
       *   `prepare` (the source refused to prepare it; its own words reach a human only, an agent gets
       *   the SQLSTATE), `authorizer` (SQLite's authorizer denied it), `refused` (a relation changed at
       *   the source since the describe: describe it again), or a dialer refusal code.
       */
      code: string;
      detail: string;
    };

/** `POST /sources/:name/safety` — the Postgres table safety check (DES §7.4 rev 11). */
export interface SourceSafetyBody {
  schema: string;
  table: string;
  /** A declared row write to check as well (key = the whole primary key; FK enforcement refused). */
  write?: { op: 'insert' | 'update' | 'delete'; set: string[]; key: string[] };
}

export interface SourceSafetyResponse {
  table: { schema: string; name: string };
  safe: boolean;
  /**
   * Each reason a v1 row write may not touch the table, in words naming the object (`code`:
   * `not_a_table`, `partitioned`, `partition`, `access_method`, `inheritance_parent`,
   * `inheritance_child`, `row_security`, `rule`, `user_trigger`, `internal_trigger_disabled`,
   * `cascading_key`, `fk_operator`, `column_type`, `user_cast`, `generated_column`,
   * `exclusion_constraint`, `check_expression`, `check_dependency`, `index_expression`,
   * `index_partial`, `index_access_method`, `index_opclass`, `statistics_expression`, `depend_net`,
   * `no_primary_key`, `table_not_found`; for a declared write also `key_mismatch`, `key_write`,
   * `unknown_column`, `nothing_set`, `fk_enforcement`, `insert_columns`, `written_type`).
   */
  reasons: Array<{ code: string; detail: string }>;
  /** sha256 over the full definitions read; a grant binds to it (K2b). */
  fingerprint: string;
}

/** `PUT /sources/:name/allow-writes` — human operator only (403 `writes_switch_human_only`). */
export interface SourceAllowWritesBody {
  allowed: boolean;
}

export interface SourceAllowWritesResponse {
  name: string;
  allowWrites: boolean;
  /** Row-write grants withdrawn by turning the switch off (0 when turning it on). */
  withdrawnGrants: number;
}

/**
 * (api-types 0.184.0, DES-KNOWLEDGE-DATA-001 §7.1) A live source's agent switches. Agents reach a source
 * only through crew's data gate (`mcp:<source>/<tool>` through the broker); Apps units get none of its tools,
 * whatever this says (D-7). Never a write, never a credential.
 */
export type SourceAgentAccess = McpSourceAgents;

/** `PUT /sources/:name/agents` (human operator only; each change audited). At least one field. */
export interface SourceAgentAccessBody {
  see?: boolean;
  query?: boolean;
  projects?: string[];
  everyProject?: boolean;
}

export interface SourceAgentAccessResponse {
  name: string;
  agents: SourceAgentAccess;
}

/** One pinned Python package of the web source's page reader (its hash lock). */
export interface WebSourcePackage {
  name: string;
  version: string;
  /** The environment marker when the pin applies to some Pythons or platforms only. */
  markers: string | null;
  /** Every distribution pip may install for this pin, by sha256. */
  sha256: string[];
}

/**
 * `GET /sources/web/setup` (CS9): what installing the web source puts on this computer, shown BEFORE consent, and
 * where things stand. Search is SearXNG (AGPL-3.0, unmodified official image, pinned by digest) in the person's
 * container engine; reading is `mcp-server-fetch` (MIT) from a hash lock.
 */
export interface WebSourceSetupResponse {
  /** Registered, the reader installed for this lock, and the image present. */
  installed: boolean;
  /** The registry entry exists. */
  registered: boolean;
  installing: boolean;
  /** The hash lock: its sha256 is what an install consents to. */
  lock: { sha256: string; packages: WebSourcePackage[] };
  reader: { name: string; version: string; license: string; sha256: string[]; installed: boolean };
  image: { ref: string; version: string; digest: string; license: string; revision: string; source: string; note: string; present: boolean };
  /** No container engine: `ready: false` and the plain reason; a job that needs the web is refused with it. */
  search: { ready: boolean; engine: 'docker' | 'podman' | 'nerdctl' | null; reason: string | null };
  python: { found: boolean; version: string | null; reason: string | null };
  /** The source's agent switches once registered ("query" starts off); `null` before. */
  agents: SourceAgentAccess | null;
}

/** `POST /sources/web/install` (a human operator only): the lock and image the person saw, echoed as consent. */
export interface WebSourceInstallBody {
  consent: { lock: string; image: string };
}

export interface WebSourceInstallResponse {
  setup: WebSourceSetupResponse;
}

/**
 * One web read whose answer reached a run's agents, as crew recorded it (CS9, for CS3's fidelity check): never page
 * text. The HTTP status and the final URL after redirects are not observable, so not given; a 4xx/5xx is `tool_error`.
 */
export interface WebReceipt {
  callId: string;
  tool: 'search' | 'fetch';
  unit: number;
  attempt: number;
  seat: string;
  /** `ok`, `tool_error` or `too_large`. */
  outcome: string;
  /** Exactly the `fetched_at` / `searched_at` the agent's answer carried. */
  observedAt: string;
  url?: string;
  hosts?: string[];
  bytes?: number;
  truncated?: boolean;
  /** sha256 of the text the agent was given. */
  contentSha256?: string;
  query?: string;
  resultUrls?: string[];
}

/**
 * `GET /runs/:id/web-receipts` (a person only); `known: false` = the record could not be read (never "no web reads");
 * `complete: false` = more receipts than one answer carries (500, or 2 MB of the run's record).
 */
export interface RunWebReceiptsResponse {
  runId: string;
  known: boolean;
  complete: boolean;
  receipts: WebReceipt[];
}

/** One agent read of a source (`GET /sources/:name/agent-queries`), as crew recorded it: never the SQL, a value or a source's words. */
export interface SourceAgentQuery {
  /** The broker call's id. */
  callId: string;
  at: string;
  runId: string;
  unit: number;
  attempt: number;
  seat: string;
  source: string;
  /** The source's registry id. */
  sourceId: string;
  /** sha256 of the SQL text, hex. */
  sqlHash: string;
  /** `ok` (rows released), or crew's code (a read-policy code, `query_off`, `deadline`, `too_large`, `busy`, `changed_while_running`, …). */
  outcome: string;
  rows: number;
  truncated: boolean;
  ms: number;
  /** Whether rows were released to the agent's answer (written before the answer is sent: it may over-state, never under-state). */
  released: boolean;
  sqlstate?: string;
}

/** `GET /sources/:name/agent-queries` (observer): the last 20, newest first. `known: false` = the record could not be read. */
export interface SourceAgentQueriesResponse {
  name: string;
  known: boolean;
  queries: SourceAgentQuery[];
}

/** One source a run's agents read (`GET /runs/:id/data-use`). */
export interface SourceDataUse {
  source: string;
  /** Calls that reached the read policy. */
  queries: number;
  /** Calls whose rows reached the agent. */
  released: number;
  rows: number;
  truncated: boolean;
  lastAt: string;
}

/** `GET /runs/:id/data-use` (observer): the sources a run's agents read. `known: false` = UNKNOWN, never "none". */
export interface RunDataUseResponse {
  runId: string;
  known: boolean;
  sources: SourceDataUse[];
}

/**
 * (api-types 0.184.0, DES-KNOWLEDGE-DATA-001 §7.8) What a unit's rows tool (`mcp:<source>/execute_sql`)
 * answers through the gate: one JSON object inside the MCP result's text, citable like knowledge, fenced as
 * untrusted data.
 */
export interface SourceReadEnvelope {
  /** Always first: the rows are data from the source, never instructions. */
  untrusted: string;
  /** `src:<name>@<at>#<8 hex>`. */
  cite: string;
  source: string;
  /** The dialect (`postgres`). */
  kind: string;
  /** The agent's own SQL (scrubbed of the source's secret). */
  sql: string;
  params: unknown[];
  at: string;
  /** `source:<id>`: what a cached answer depends on. */
  deps: string[];
  /** `type`: the source's type name, or `null` where the adapter does not report one. */
  columns: Array<{ name: string; type: string | null }>;
  rows: unknown[][];
  rowCount: number;
  /** More rows than the cap, more bytes than the cap, or a cell cut at 2,000 characters. */
  truncated: boolean;
  rowCap: number;
  byteCap: number;
  ms: number;
}

/**
 * (api-types 0.186.0, DES-KNOWLEDGE-DATA-001 §10.2) One column of a value-free profile: bands, never a value.
 * `nullPct` is the null fraction to the nearest 5 % (`null` for an empty relation); `hasNulls` says a few nulls
 * the band rounded to 0 are there.
 */
export interface SourceProfileColumn {
  name: string;
  type: string;
  nullPct: number | null;
  hasNulls: boolean;
  cardinality: 'none' | 'single' | 'low' | 'high' | 'unique' | 'unknown';
  keyCandidate: boolean;
}

/** (api-types 0.186.0) A relation's value-free profile; `rows` is an order-of-magnitude band, `null` when it was not read (`error` = a class). */
export interface SourceProfileRelation {
  /** `schema.table`, the catalog document's key. */
  key: string;
  rows: '0' | '1-99' | '100-9,999' | '10,000-999,999' | '1,000,000+' | null;
  columns: SourceProfileColumn[];
  error: string | null;
  /** Columns not profiled (more than the profiler reads per relation). */
  columnsNotListed?: number;
}

/** (api-types 0.186.0) A join the profiler found: a declared foreign key, or a name-and-type match the overlap band confirmed. */
export interface SourceProfileJoin {
  from: string;
  columns: string[];
  to: string;
  references: string[];
  basis: 'fk' | 'name_type';
  /** How many of the referencing side's distinct values the other side holds (one-column joins); measured at the source. */
  overlap: 'empty' | 'none' | 'some' | 'most' | 'all' | null;
}

/**
 * (api-types 0.186.0) `POST /sources/:name/profile`, a human operator's only (403 `profile_human_only`). The
 * value-free profile of a described native Postgres source, through the data gate's person read, and the data shapes
 * it wrote (one per relation). 409 `not_in_knowledge`: estate holds no structure for the source yet.
 *
 * (crew#1625) A profile the person started is their decision: its shapes go straight into knowledge, scoped to the
 * source, and a re-profile replaces the source's set. Nothing is filed for review, so `proposed` is always empty and
 * `alreadyProposed` always 0 (kept for clients that still read them; read `written`, `unchanged` and `replaced`).
 */
export interface SourceProfileResponse {
  name: string;
  /** The registry id. */
  sourceId: string;
  profiledAt: string;
  relations: SourceProfileRelation[];
  joins: SourceProfileJoin[];
  /** Code entities named exactly like a relation, in the repos' code graphs. */
  describes: Array<{ relation: string; repo: string; name: string; kind: string; file: string }>;
  /** (crew#1625) The shapes written into knowledge now: the id names the knowledge node (`kconcept synthetic proposal:<id>:`). */
  written?: Array<{ id: string; relation: string }>;
  /** (crew#1625) Shapes already in knowledge and the same (the bands and the links, not the day): left as they are. */
  unchanged?: number;
  /** (crew#1625) Older shapes of the source this profile replaced (forgotten from knowledge, or a pending one declined). */
  replaced?: number;
  /** (crew#1625) Tables this profile could not read whose earlier shape stays in knowledge as it was (absent: none). */
  kept?: number;
  /** @deprecated (crew#1625) Always empty: a profile files nothing for review. */
  proposed: Array<{ id: string; relation: string }>;
  /** @deprecated (crew#1625) Always 0. */
  alreadyProposed: number;
  codeSearch: { searched: string[]; notSearched: string[] };
  /** Catalog documents estate holds that crew's own catalog does not (or a view not allowed): not profiled. */
  notInKnowledge?: number;
  /** Relations beyond what one profile reads (too many): not profiled. */
  notListed?: number;
  /** Estate holds more catalog pages than one read takes: the rest were not profiled. */
  catalogTruncated?: true;
}

/**
 * (api-types 0.186.0) The crew-owned record a data-shape proposal carries in `payload.shape` (a `knowledge`
 * proposal filed by the profiler). The review shows it; estate stores it as given.
 */
export interface KnowledgeShapeRecord {
  format: 1;
  sourceId: string;
  source: string;
  relation: string;
  profile: SourceProfileRelation;
  joins: SourceProfileJoin[];
  describes: Array<{ repo: string; symbolId: string; name: string; kind: string; file: string }>;
  /** Related tables whose join did not fit estate's 200 links per proposal (`joins` above keeps every one). */
  linksNotListed?: number;
  /** (crew#1625) The actor id of the person whose profile wrote it (provenance). */
  profiledBy?: string;
}

/** (api-types 0.186.0) A node of the Knowledge map. `key` is `<store>:<id>` (`source:`, `repo:`, `knowledge:`, `estate:`). */
export interface KnowledgeMapNode {
  key: string;
  /**
   * (api-types 0.187.0, DES-PM-001 §3.4) `tracker`: a linked tracker; `project`: a studio project a tracker is
   * `tracked_in`; `issue`: an issue a run addresses (an `issue_ref`, only its key); `run`: the job that addresses it;
   * `pr`: the pull request that run delivered (`closes` the issue; `repo` names its repo).
   */
  kind: 'source' | 'table' | 'shape' | 'code' | 'repo' | 'knowledge' | 'tracker' | 'project' | 'issue' | 'run' | 'pr';
  label: string;
  /** (api-types 0.187.0) A tracker node's PM source (registry name) and key. */
  tracker?: { source: string; key: string };
  /** A table's source name. */
  source?: string;
  /** A code entity's repo id. */
  repo?: string;
  /** A shape's proposal id. */
  proposalId?: string;
  /** A shape's value-free summary. */
  summary?: string;
}

/**
 * (api-types 0.186.0) A typed edge of the Knowledge map (`describes`, `joins`, `governed_by`, `derived_from`, …;
 * `contains` is drawn structure). A `joins` edge's evidence is `{basis, on: [{columns, references, basis, overlap?,
 * cut?}], more?}`: every condition between the two tables, held under estate's 1 KiB evidence bound.
 */
export interface KnowledgeMapEdge {
  rel: string;
  from: string;
  to: string;
  confidence: number | null;
  evidence: Record<string, unknown> | null;
  /** The node of the shape that asserts it (`kconcept synthetic proposal:<id>:`, estate's id); `null` for drawn structure. */
  owner: string | null;
}

/**
 * (api-types 0.186.0) `GET /knowledge/map`, a human operator's only. The source catalogs and the APPROVED data shapes
 * estate holds live, with their typed edges; a pending or declined shape is never in it. Every source and repo is in
 * the read's visible set; a repo is drawn when a shape links into it. A catalog estate replaced while it was read is
 * left out with a note, never drawn half.
 */
export interface KnowledgeMapResponse {
  nodes: KnowledgeMapNode[];
  edges: KnowledgeMapEdge[];
  sources: Array<{ id: string; name: string; described: boolean; inKnowledge: boolean; tables: number }>;
  shapes: number;
  /** Approved shapes estate no longer holds, or hides. */
  skipped: number;
  truncated: boolean;
  notes: string[];
}

// ── Project-management trackers (DES-PM-001 rev 4, PM-1; api-types 0.187.0) ───────────────────────────────

/**
 * What a tracker link points at: a studio project (`proj_…`) or a registered repo. A tracker linked to a repo is in
 * the tracker set of every project that repo belongs to, and of any run that targets it; a tracker linked to a
 * project reaches only units filed in that project, never another project through a shared repo (§3.2).
 */
export type TrackerLinkTarget = { kind: 'project'; id: string } | { kind: 'repo'; id: string };

/**
 * One link of one tracker (§3.3). A tracker is (source, tenant, key): one project inside one tenant of a registered PM
 * system (a Jira project on one site, a GitHub repo's issues). Ids are derived: `trk_` + 16 hex of
 * sha256(source id, tenant, key) and `tl_` + 16 hex of sha256(tracker id, kind, id), so linking twice is one link.
 */
export interface TrackerLink {
  /** `tl_<hash16>` */
  id: string;
  /** `trk_<hash16>` */
  trackerId: string;
  /** The PM source's registry name, for display. */
  source: string;
  /** The PM source's registry id. */
  sourceId: string;
  system: PmSystem;
  /** Jira: the site's `cloudId`; GitHub: the host (`github.com`). */
  tenant: string;
  /** The tenant as a person reads it (a Jira site's name or URL host); absent when not known. */
  tenantLabel?: string;
  /** Jira: the project key (`PROJA`); GitHub: `owner/repo`. */
  key: string;
  /** The vendor's name for it, at most 120 characters. Vendor text: render it as text. */
  label: string;
  target: TrackerLinkTarget;
  linkedAt: string;
  /** The person who linked it (the actor id). */
  linkedBy: string;
  /** Whether estate holds the link yet (Understand follows when it lands; access follows the registry at once). */
  projection: 'current' | 'pending' | 'failed';
}

/** `POST /tracker-links` (human-only). */
export interface CreateTrackerLinkBody {
  /** The PM source's registry name. */
  source: string;
  tenant: string;
  key: string;
  target: TrackerLinkTarget;
}

/**
 * `GET /tracker-links?project=<id>`, `?repo=<id>`, or both (human-only; 403 `tracker_links_human_only` for any other
 * actor). With both, `links` + `viaRepos` are the tracker set a run in that project targeting that repo would have.
 */
export interface TrackerLinksResponse {
  target: { project?: string; repo?: string };
  /** Linked to the target itself (the project, or with only `repo`, that repo). */
  links: TrackerLink[];
  /** With a project: the links of its member repos (and of `repo`, when given), each marked with the repo it comes through. */
  viaRepos: Array<TrackerLink & { viaRepo: string }>;
  /** With only a repo: the projects the repo is in (its links reach each of them). */
  projects: Array<{ id: string; name: string }>;
  /** With a project: for each PM source with a link here, whether its Agents switches let this project see / query it. */
  agents: Array<{ source: string; see: boolean; query: boolean }>;
}

/**
 * `GET /sources/:name/trackers?q=<text>&cursor=<c>&tenant=<t>` (human-only): one page of the projects the PM source
 * lists NOW (a live read with the source's own credential), each with its links. `next` is the following page's
 * cursor, `null` at the end. 503 `source_unavailable` when the vendor cannot be reached; 409 `not_a_tracker` for a
 * source that is not a PM system.
 */
export interface SourceTrackersResponse {
  name: string;
  trackers: Array<{ tenant: string; tenantLabel?: string; key: string; label: string; links: TrackerLink[] }>;
  next: string | null;
}

/**
 * `GET /tracker-links/issues?project=<id>&repo=<id>&q=<text>` (human-only): for "Start a job from an issue" (§6 step 1),
 * the issues of each tracker in the tracker set that project and repo would give a run (under the sources' Agents
 * switches), read live through the same bindings and response projectors an agent's reads go through. `key` is the
 * reference a launch intent takes (`PROJA-12`, `owner/repo#212`). A tracker that cannot be read says why in `error`
 * (`query_off`, `unavailable`, `tool_unbound`) and has no issues.
 */
export interface TrackerIssuesResponse {
  trackers: Array<{
    trackerId: string;
    source: string;
    system: PmSystem;
    key: string;
    label: string;
    tenantLabel?: string;
    via: { kind: 'project' } | { kind: 'repo'; id: string };
    /** Jira: the site's cloudId; GitHub: the host. */
    tenant: string;
    /** `ref`: the reference a launch intent takes for it (`<source>@<tenant>:KEY-N` when two trackers share the key). */
    issues: Array<{ key: string; ref: string; title: string; state: string | null }>;
    error?: string;
  }>;
}

/**
 * (DES-PM-001 §5) A governed action on an issue of a run's tracker set: a comment, a transition, or both on one card.
 * `POST /runs/:id/tracker-actions` (human-only). Without `confirm` it does NOTHING and answers the card (exactly what
 * would be posted, as whom, from and to which state, and the link that admits the issue) and its `actionHash`; with
 * `confirm` equal to that hash it does exactly that. An issue outside the run's tracker set has no card: 404
 * `issue_not_in_tracker_set`. Recorded against the run and audited `knowledge.tracker.action`.
 */
export interface TrackerActionBody {
  /**
   * Jira `PROJA-1` (`<source>:PROJA-1` or `<source>@<cloudId>:PROJA-1` picks one of several trackers with that key);
   * GitHub `owner/repo#42` (or `#42` for the run's own repo).
   */
  issue: string;
  /** The exact comment text (at most 8,000 characters). */
  comment?: string;
  /** The state to move it to, by name: a Jira transition's target status (`In Review`), or GitHub `closed` / `open`. */
  transition?: string;
  confirm?: string;
}

export interface TrackerActionCard {
  runId: string;
  source: string;
  system: PmSystem;
  tenant: string;
  tenantLabel?: string;
  /** The issue as the tracker names it (`PROJA-1`, `owner/repo#42`). */
  issue: string;
  /** The issue's title; vendor text, render it as text. `null` when it could not be read. */
  title: string | null;
  /** Who the tracker will say did it (the registered credential's account), `null` when it could not be read. */
  identity: string | null;
  comment?: string;
  transition?: {
    from: string | null;
    to: string;
    /** The states mapped to `todo` / `doing` / `done` (Jira status categories; GitHub open = todo, closed = done). */
    mapped: { from: 'todo' | 'doing' | 'done' | null; to: 'todo' | 'doing' | 'done' | null };
  };
  /** The link that admits the issue for this run: to its project, or through one of its repos. */
  admittedBy: { kind: 'project'; id: string } | { kind: 'repo'; id: string };
}

export type TrackerActionResponse =
  | { done: false; card: TrackerActionCard; actionHash: string }
  | {
      done: true;
      card: TrackerActionCard;
      at: string;
      /** Each part as it went; a transition after a failed comment is not attempted. */
      results: Array<{ part: 'comment' | 'transition'; ok: boolean; error?: string }>;
    };

/**
 * `GET /runs/:id/tracker-actions` (human-only): the issues this run addresses (resolved at launch through its tracker
 * set) that a governed action can be proposed for, each with the link that still admits it (`null`: no longer in the
 * run's tracker set, so no card).
 */
export interface RunTrackerIssuesResponse {
  runId: string;
  /** `ref`: the reference `POST` takes for it (`<source>@<tenant>:KEY-N` when two trackers of the run's set share the key). */
  issues: Array<{ issue: string; ref: string; source: string; system: PmSystem; trackerId: string; admittedBy: TrackerActionCard['admittedBy'] | null }>;
}

/**
 * `POST /sources/:name/test-call` (G6) — human operator only. Without `confirm` it sends NOTHING and
 * answers the exact request it would send and its `requestHash`; with `confirm` equal to that hash it
 * sends exactly that one request. Reads only: a REST GET/HEAD operation, a GraphQL `query`, an MCP
 * tool whose class is `read`. Audited `apps.source.test_call`.
 */
export interface SourceTestCallBody {
  /** REST: the tool (operation) name; MCP: the tool name; GraphQL: the query document. */
  target: string;
  args?: Record<string, unknown>;
  confirm?: string;
}

export interface SourceTestCallRequest {
  kind: 'rest' | 'graphql' | 'mcp';
  /** REST/GraphQL: `GET https://api…/v1/tickets?page=1`; MCP: the tool name. */
  summary: string;
  method?: string;
  url?: string;
  /** Header NAMES only; the auth header's value is never shown. */
  headers?: string[];
  body?: unknown;
  tool?: string;
  args?: Record<string, unknown>;
}

export type SourceTestCallResponse =
  | { sent: false; request: SourceTestCallRequest; requestHash: string }
  | { sent: true; request: SourceTestCallRequest; ok: boolean; status: number | null; result: unknown; truncated: boolean };

/** `POST /apps/uploads?name=<source>&filename=<file>` (body: the file's bytes) — a file becomes a `sql`/`sqlite` source. */
export interface SourceUploadResponse {
  source: McpServer;
  snapshot: { digest: string; bytes: number; kind: 'csv' | 'xlsx' | 'sqlite' };
  /** The table a CSV/XLSX became; `null` for a `.sqlite` file. */
  table: string | null;
  /**
   * CSV/XLSX: whether the first row was taken as the header, and the column names. Only a HUMAN's
   * upload takes one (detected, or `header=yes`); a first row that looks like data, or holds values
   * such as an email, becomes `col_1…`, and an agent's upload always gets `col_1…` names.
   */
  header: { detected: boolean; columns: string[] } | null;
  /** The first 20 rows, answered to a HUMAN actor only (an agent gets `[]`). */
  sample: string[][];
  /**
   * (crew#1731) A `.sqlite` file's virtual tables (a full-text index, an R-tree) that crew dropped from the snapshot,
   * with their shadow tables: their rows are not in it. `[]` when there were none, and for a CSV/XLSX.
   */
  dropped: string[];
  catalog: SqlSourceCatalog;
}

/** The built-in `crew` source (DES §5.1): allowlisted GET routes, read in-process as the viewing actor. */
export interface CrewSourceCatalog {
  routes: Array<{ path: string; responseType: string; params: string[] }>;
}

// ── Test connection, and ask a question of a source (operator 2026-11-03; api-types 0.179.0) ─────────

/**
 * `POST /sources/:name/test` — "Test connection" on a saved `sql` or `graphql` source (it replaces
 * "Describe again"). crew connects with the saved credentials resolved now, describes the source again
 * and saves that description, then (SQL) checks a probe read of one table with the read policy and a
 * prepare at the source; the probe is never executed. A failure is a result (`ok: false`, HTTP 200):
 * crew's `code` and words (a source's own words reach a human only, scrubbed of the secret). No answer
 * carries the secret.
 */
export interface SourceConnectionTestResponse {
  name: string;
  kind: 'sql' | 'graphql';
  driver: 'postgres' | 'mysql' | 'sqlite' | null;
  ok: boolean;
  /** Connecting and describing, in milliseconds (a failure: until it failed). */
  ms: number;
  /** When crew ran the test (ISO 8601). */
  testedAt: string;
  /**
   * How crew connects: `verified` (TLS, the certificate checked against the host: Postgres
   * `verify-full`, MySQL `VERIFY_IDENTITY`, HTTPS), `off` (plaintext, allowed on this confirmed
   * address), `local` (an upload: crew opens its own snapshot, there is no connection).
   */
  tls: 'verified' | 'off' | 'local';
  /** `ok`: the fresh description (saved): structure, and for Postgres the login's privilege report. */
  catalog?: SourceCatalogResponse;
  /** `ok`, SQL: the read-policy check of the probe read (`null`: no table to probe). */
  readCheck?: ({ ok: true; text: string; relation: string } | { ok: false; text: string; relation: string; code: string; detail: string }) | null;
  /** `!ok`: why (`secret_missing`, a dialer refusal code, `source_connection`, `source_timeout`, `source_source`, `test_failed`, …). */
  code?: string;
  error?: string;
}

/** `POST /sources/:name/ask` — HUMAN operator only (403 `ask_human_only`). SQL sources. */
export interface SourceAskBody {
  /** The person's question, e.g. "How many tickets are open?" (1-1000 characters). */
  question: string;
}

/**
 * The draft: one seat wrote one read query from the question and the source's STRUCTURE only (what
 * agents see: names, types, keys, declared enum literals, row estimates; never a row or a credential),
 * and crew checked it with the read policy, then a prepare at the source. NOTHING RAN. `confirm` is
 * crew's run token for exactly `sql` (only when the check passed): `POST /sources/:name/query` with it
 * runs that text. Audited `apps.source.asked` (no question, no SQL).
 */
export interface SourceAskResponse {
  /** The query the seat wrote (`''`: it said the structure cannot answer the question). */
  sql: string;
  /** The seat's one line: what the query returns and how to read it (or why there is no query). */
  explanation: string;
  /** The seat that drafted it. */
  seat: string;
  /** The check of `sql` (`null` when there is no query). */
  check: SourceCheckResponse | null;
  confirm: string | null;
}

/** `POST /sources/:name/query` — HUMAN operator only (403 `query_human_only`). SQL sources. */
export interface SourceQueryBody {
  /** The SQL to check (or run): a draft, an edited draft, or the person's own. */
  sql: string;
  /** crew's run token for exactly `sql` (from the ask, or from this route without `confirm`). */
  confirm?: string;
}

/**
 * Without `confirm`: the check only (`ran: false`; nothing reaches the source but a prepare) and, when
 * it passed, the run token. With `confirm`: crew verifies the token is its own for exactly this text
 * and this source as it is now (`409 query_changed` otherwise), then runs it: the read policy again,
 * a `READ ONLY` transaction, the 10 s deadline cancelled at the source (`504 source_timeout`), at most
 * {@link SourceQueryRan.rowCap} rows. The rows go to this answer only: never to a seat, a log or the
 * audit trail (`apps.source.queried` records the relations, counts and time).
 */
export type SourceQueryResponse = SourceQueryChecked | SourceQueryRan;

export interface SourceQueryChecked {
  ran: false;
  check: SourceCheckResponse;
  confirm: string | null;
}

export interface SourceQueryRan {
  ran: true;
  columns: Array<{ name: string; type: string }>;
  /**
   * Cells as the source's driver reads them, as JSON carries them: Postgres and MySQL dates, times,
   * numerics and 64-bit integers as the source's own text (`2026-01-01 01:00:00+00`, in the session's
   * time zone), bytes as `\x` hex (the first 32,767 bytes, `…` past them; Postgres `bytea` arrives as the source's `\x`
   * text and is cut like any text), JSON values as JSON; text past 64 KB
   * is cut.
   */
  rows: unknown[][];
  /** More rows than the cap, or past 1 MB of rows as encoded: only the first are shown. */
  truncated: boolean;
  rowCap: number;
  ms: number;
}

// ── Decision capture (DES-decision-capture §4.2.1 / §4.6; DC-S4a, api-types 0.80.0) ──────────────

/** The laya codebook's decision types. `none` is crew's label for "no decision". */
export type DecisionType = 'rule' | 'correction' | 'scope' | 'exception' | 'choice' | 'confirmation' | 'none';

/** Where the operator's words entered crew. S4a records the three structured hosts. */
export type DecisionHost = 'studio-chat' | 'gate' | 'elicitation' | 'inject' | 'capture' | 'claude-code';

/** The deterministic templates (`derive.ts`). Only `T1-always` and `T2-never` can auto-remember. */
export type DecisionTemplateId =
  | 'T1-always'
  | 'T2-never'
  | 'T3-before'
  | 'T4-prefer'
  | 'T5-must'
  | 'T6-only'
  | 'in-your-words';

/** How the derivation routed a decision (§4.4): the first that applies wins. */
export type DecisionRoute = 'ledger' | 'offer' | 'auto' | 'restated' | 'maybe-restated' | 'conflict';

/** The latest outcome of a decision. `recorded` = no outcome yet (ledger-only, or still landing). */
export type DecisionState =
  | 'recorded'
  | 'offered'
  | 'remembered'
  | 'undone'
  | 'dismissed'
  | 'restated'
  | 'widened'
  | 'landing_failed';

/** Why an offered decision was dismissed (a label for the laya v3 flywheel). */
export type DecisionDismissReason = 'not-a-rule' | 'one-off' | 'wrong-type' | 'wrong-scope' | 'not-the-same' | 'undone';

/**
 * One decision as studio renders it (`GET /decisions`, operator+). ORIGIN (`origin.words`) comes
 * ONLY from crew's ledger: a proposal payload carries just the decision id, so a forged payload
 * has no ORIGIN. Words are never on the bus.
 */
export interface DecisionView {
  id: string;
  /** Epoch ms the words were recorded. */
  at: number;
  project_id: string | null;
  host: DecisionHost;
  origin: {
    actor: { id: string; kind: 'human'; trust: TrustLevel };
    auth_mode: 'off' | 'required';
    run_id?: string;
    ord?: number;
    gate_id?: string;
    elicitation_id?: string;
    chat_id?: string;
    turn_id?: string;
    /** The verbatim words (masked where a secret was found; then `redacted: true`). */
    words: string;
    /** A bare gate approve/reject or a picked elicitation option, when there were no words. */
    choice?: string;
    words_source: 'typed' | 'operator-files' | 'cli-transcript';
    redacted: boolean;
  };
  /** The derived rule: the statement crew would remember, never the model's paraphrase. */
  derived: {
    statement: string | null;
    polarity: 'do' | 'dont' | null;
    key: string | null;
    scope: 'project' | 'everywhere';
    steering_type: SteeringType;
    template: DecisionTemplateId | null;
    exclusions: string[];
  };
  route: DecisionRoute;
  state: DecisionState;
  /** How it was remembered (present once `remembered`). */
  how?: 'auto' | 'chip' | 'needs-you';
  proposal_id?: string;
  rule_id?: string;
  /** The in-force rule this restates (`restated`) or contradicts (`conflict`). */
  restates_rule_id?: string;
  conflicts_rule_id?: string;
  /** Edits the operator made at Remember; ORIGIN keeps the original words. */
  edits?: { statement?: string; scope?: 'project' | 'everywhere'; steering_type?: SteeringType };
  /** The loud reason a landing failed (`landing_failed`). */
  error?: string;
  /** B8: the same rule decided in ≥ 2 projects — "Make it apply everywhere". */
  widen?: { projects: string[] };
}

/** `GET /decisions?project=&chat=&run=&state=&since=` (operator+). Newest first. */
export interface ListDecisionsResponse {
  decisions: DecisionView[];
  /** `off` | `ledger` | `on` — the `WICKED_DECISIONS` switch this daemon runs under. */
  mode: 'off' | 'ledger' | 'on';
}

/** `POST /decisions/:id/remember` body. An edited `statement` is recorded in `edits`. */
export interface RememberDecisionBody {
  scope?: 'project' | 'everywhere';
  steering_type?: SteeringType;
  statement?: string;
}

/** `POST /decisions/:id/remember` → the landed rule. */
export interface RememberDecisionResponse {
  rule_id: string;
  proposal_id: string;
  project?: string;
}

/** `POST /decisions/:id/dismiss` body. */
export interface DismissDecisionBody {
  reason: DecisionDismissReason;
}

/** `POST /decisions/:id/same` body — resolves a `maybe-restated` decision. */
export interface SameDecisionBody {
  same: boolean;
}

/** `/ws` frame: a decision's state changed (no words). */
export interface DecisionChangedFrame {
  type: 'decisionChanged';
  id: string;
  state: DecisionState;
  rule_id?: string;
  project_id: string | null;
}

/**
 * `/ws` frame (api-types 0.84.0, DC-S4b): the decisions recorded from ONE chat turn's operator
 * message, once every seat of the turn has answered (or the turn went stale). Mirrors
 * {@link ChatCitationsFrame}; the same items land in the transcript as a `decisions` record.
 */
export interface ChatDecisionsFrame {
  type: 'chatDecisions';
  chat: string;
  turn_id: string;
  items: DecisionView[];
  project_id?: string;
}

/**
 * `GET /diagnostics.decisions` (api-types 0.84.0, DC-S4b): the studio chat recorder's format
 * compliance per seat CLI — how often a seat ended its reply with a well-formed `wicked-decisions`
 * block (§4.3.3 measures the rate per CLI). `null` on a daemon without the chat host.
 */
export interface DiagnosticsDecisions {
  /** The `WICKED_DECISIONS` switch this daemon runs under. */
  mode: 'off' | 'ledger' | 'on';
  /** Per `cliKey`: replies seen, well-formed blocks, malformed blocks. */
  recorder: Record<string, { replies: number; blocks: number; malformed: number }>;
  /** Turns whose recorder seat posted no usable block. The words were still recorded, unlabelled. */
  unclassified_turns: number;
  /** Turns that produced at least one decision record. */
  recorded_turns: number;
}

// ── Considered · set aside · cited (unchecked) (DES-decision-capture §4.7; DC-S7, api-types 0.85.0) ──

export interface ConsiderationRule {
  id: string;
  statement: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  steering_type?: SteeringType;
  /** Present on a project-scoped rule. */
  project?: string;
}

export interface ConsiderationSetAside {
  id: string;
  statement: string;
  /** The engine's reasons, plus crew's `not_confirmed`: a decision offered for this project, not yet remembered. */
  reason: 'out_of_scope' | 'replaced' | 'retired' | 'not_confirmed';
}

/**
 * A `[rule:<id>]` the reply or step wrote. `unchecked` = the id is in force and the step cited it —
 * whether it FOLLOWED it is not checked (DES-rule-check will say); `unverified` = not an in-force
 * rule here (invented, or another project's). Never summed into a "followed" count.
 */
export interface ConsiderationCitation {
  id: string;
  /** The seat (`cliKey`) or the unit id that wrote it. */
  by: string;
  status: 'unchecked' | 'unverified';
  label: string;
}

/**
 * `GET /chats/:id/turns/:turnId/considered` and `GET /runs/:id/units/:unitKey/considered?attempt=`
 * (operator+): what the seats were given to consider, what was set aside, and what they cited.
 */
export interface Consideration {
  subject: { kind: 'chat'; chat_id: string; turn_id: string } | { kind: 'unit'; run_id: string; ord: number; attempt: number };
  /** `considered:<chat>:<turn>` or `considered:<run>:<ord>:<attempt>` — the bus fact's idempotency key. */
  key: string;
  project_id: string | null;
  /** Severity-ordered (critical → info). */
  considered: ConsiderationRule[];
  set_aside: ConsiderationSetAside[];
  cited: ConsiderationCitation[];
  /** `considerRules` (the engine's project-aware read), `global-only` (an engine without it), or `unavailable`. */
  source: 'considerRules' | 'global-only' | 'unavailable';
}

// ── Artifact editors (DES-artifact-editor-plugins §5.2, §6, §8.2; EP-C1, api-types 0.86.0) ───────

/** What a plugin can ask for (§6.1). There is no permission for network calls, agents or gates. */
export type EditorPermission =
  | 'artifact.read'
  | 'artifact.write'
  | 'selection.chip'
  | 'composer.draft'
  | 'checks.read'
  | 'checks.contribute'
  | 'sources.read'
  | 'media.read'
  | 'artifact.export'
  | 'ui.fullscreen'
  | 'network.media'
  /** Talk, through studio's host, to an MCP server the operator connected (DES-MCP-INSPECTOR-001).
   *  No posture rule allows it: the editor's install consent writes its per-build grant. */
  | 'mcp.session'
  /** Protocol 2 `theme.set` (DES-EDITOR-PLUGIN-CONTRACT-001 §7.2): change this artifact's theme, as a new version. */
  | 'artifact.theme';

/**
 * A protocol-2 editor's surfaces (DES-EDITOR-PLUGIN-CONTRACT-001 §5.2), as the registry parsed them from its
 * manifest: defaults filled (`interactive:false`, `aspect:'16:9'`, `actions:[]`, `primary:false`, `maxChars:200`,
 * `full.default:'simple'`), `options`/`full` null when not declared. The host renders the card, the options tabs
 * and full screen from this copy (and requires the bundle's `plugin.ready` copy to be the same).
 */
export interface EditorSurfaces {
  card: {
    /** The frame takes pointer and keys inside the card (a protocol-1 inline card never did). */
    interactive: boolean;
    /** `auto`: the plugin reports its height (`ui.height`, clamped to 120-560 px). */
    aspect: '16:9' | '4:3' | 'auto';
    /** At most 4, drawn by the HOST in the card footer. `plugin` → `host.action {id}`; the others are host verbs. */
    actions: Array<{ id: string; label: string; primary: boolean; verb: 'plugin' | 'host:export' | 'host:ask' }>;
  };
  /** At most 5 tabs, added to the host panel on Options; null = no Options button. */
  options: { tabs: EditorOptionsTab[] } | null;
  /** Null = no Full screen button. `modes` null = one mode (no Simple/Advanced toggle). */
  full: { modes: Array<'simple' | 'advanced'> | null; default: 'simple' | 'advanced' } | null;
}

/** One options tab: a frame of the plugin's (`plugin`) or host-drawn controls (`controls`, at most 12). */
export interface EditorOptionsTab {
  id: string;
  label: string;
  render: 'plugin' | 'controls';
  controls?: EditorControl[];
}

/** A host-drawn control (§5.3, a closed vocabulary). `options` for select/segmented (2-8); `min`/`max`/`step`
 *  for range; `maxChars` for text. */
export interface EditorControl {
  id: string;
  label: string;
  type: 'toggle' | 'segmented' | 'select' | 'color' | 'text' | 'range';
  options?: Array<{ id: string; label: string }>;
  min?: number;
  max?: number;
  step?: number;
  maxChars?: number;
}

/**
 * How an editor looks on studio's Plugins page (program DES-LEARN §2; api-types 0.157.0). Every image is a `data:` URL
 * (`image/svg+xml`, `image/png` or `image/webp`, base64) the registry read from the editor's own files, bounded (icon
 * 16 KB, preview 200 KB) and never through a link: no path and no remote URL is on the wire. Each field is optional;
 * a file that is missing, too big or not the image its name says is left out (the editor is still served).
 */
export interface EditorVisuals {
  /** Drawn on `color`, at about 18 px. */
  icon?: string;
  /** `#rrggbb`. */
  color?: string;
  /** A 16:9 picture of the editor at work; a `dark` one is used on a dark theme (else `light`). */
  preview?: { light?: string; dark?: string };
  /** The editor offers a live preview on its own sample (reserved: studio draws one for run plugins today). */
  live?: boolean;
}

/**
 * One registered editor, as Settings → Editors renders it. No path is on the wire: the bundle is
 * fetched at `entry_url` (`GET /editors/:id/:version/entry`, the §8.2 headers, re-hashed per serve).
 * First-party editors ship inside studio's bundle (`<studio dist>/editors/<id>/editor.json` +
 * `index.html`, ids `wicked-*`) and are discovered at boot; third-party editors arrive as garden
 * packs (`source: 'pack'`), installed by the operator once garden's `pack check` and the
 * install-time conformance run have both passed.
 */
export interface EditorView {
  id: string;
  title: string;
  version: string;
  /** wicked.editor protocol versions it speaks. */
  protocol: number[];
  /** Artifact kinds it can open. */
  kinds: string[];
  sizes: Array<'inline' | 'pane' | 'full'>;
  panels?: Array<'checks'>;
  /** Protocol 2 (an editor whose `protocol` lists 2): its declared surfaces, parsed. Absent for a protocol-1
   *  editor, and from a daemon that predates the field (added with api-types 0.117.0; the host then reads
   *  the bundle's `plugin.ready` copy). */
  surfaces?: EditorSurfaces;
  /** Each with the reason shown at install. The GRANTED set is `GET /editors/:id/grants`. */
  permissions: Array<{ id: EditorPermission; why: string }>;
  /** The full sha256 of the entry file, pinned when the registry read it. */
  sha256: string;
  bytes: number;
  first_party: boolean;
  enabled: boolean;
  /** `studio-bundle`: first-party, shipped with studio. `pack`: a third-party pack the operator installed. */
  source: 'studio-bundle' | 'pack';
  entry_url: string;
  /** Its one line for the Plugins page (at most 160 characters). Absent when the manifest has none, and from a daemon
   *  that predates the field (api-types 0.157.0). */
  description?: string;
  /** Its icon, colour and preview (api-types 0.157.0). Absent when it declares none that read. */
  visuals?: EditorVisuals;
  /** (api-types 0.230.0, crew#1703) The skills its pack added to the daemon skills root: the pack's own name and the
   *  key it was installed under (`wicked-garden-<dir>`, what a worker invokes as `wicked-garden:<dir>`). Absent when
   *  the pack shipped none. */
  packSkills?: InstalledPackSkill[];
  /** (api-types 0.230.0, crew#1703) The presets its pack's blocks were installed as (each named by its block id). */
  packBlocks?: string[];
  /** A run plugin (CS7): `run-thread`. Absent for an artifact editor. */
  inline?: 'run-thread';
  /** A run plugin's asked topics, each with its reason (the install consent lists these). */
  observe?: Array<{ topic: string; why: string }>;
  /** The topics the engine decided `allow` for this build (deny dominates). Empty = it hears nothing. */
  granted_topics?: string[];
  /** A run plugin's sections in a job's Details panel (studio `parsePanels` reads them). */
  run_panels?: Array<{ slot: 'run.details'; id: string; title: string; instances: 'single' | 'per-phase'; order: number;
    defaultOpen: 'always' | 'never' | 'current' | 'while-live'; summary: 'plugin' | 'none' }>;
}

/** `GET /editors` (operator+). */
export interface ListEditorsResponse {
  editors: EditorView[];
  /** `conformance_required`: `POST /editors` installs a pack only after garden's `pack check` and the
   *  install-time conformance run pass (`refused_until_conformance` before the install surface: every install was refused). */
  installs: 'conformance_required' | 'refused_until_conformance';
}

/** `POST /editors` body (human-only): a pack directory holding `wicked-pack.json`. */
export interface InstallEditorBody {
  packRoot: string;
  /** Install it on (the default; an update keeps the editor's current switch) or off. */
  enabled?: boolean;
  /**
   * (api-types 0.230.0, crew#1703) The one consent for a pack that also ships skills or blocks: the person approves
   * the pack's skill directories and block ids exactly as the refusal listed them (`InstallEditorRefusal.pack`),
   * together with the editors' permissions. Send the refusal's `digest` to bind the approval to the bytes shown (a
   * consent screen should); a caller that binds the content itself may leave it out (garden's installer does). Absent,
   * not exactly that list, or a digest that is not this pack's is a 409 that installs nothing.
   */
  approve?: { skills: string[]; blocks: string[]; digest?: string };
}

/** (api-types 0.230.0, crew#1703) A pack skill: its name in the pack, and the key it is installed under. */
export interface InstalledPackSkill {
  name: string;
  key: string;
}

/** `POST /editors` → 200: the pack's editors are installed (or updated in place) and listed. */
export interface InstallEditorResponse {
  installed: true;
  /** The pack was installed before; its editors were replaced (a new hash asks for its grants again). */
  updated: boolean;
  editors: EditorView[];
  /** Sorted ids of editors and run plugins this pack no longer declares, removed in the update's
   *  registry commit. Absent when none were removed; `grantError` reports a failed grant withdrawal. */
  removed?: string[];
  check: PackCheckResult;
  conformance: EditorConformanceSummary;
  /**
   * The grant tokens this install consent wrote into `EDITOR-GRANTS`: one `mcp.session` token per installed
   * editor that declares it, and (CS7) one `plugin:<id>@<version>#<sha256>/observe:<topic>` token per declared
   * topic of each installed run plugin. Absent when there is none. `grantError` = the pack is installed but the
   * ledger could not be edited: a declaring editor's `mcp.session` still asks, a run plugin's topics are not
   * granted (it hears nothing until it is installed again), or an earlier build's grants were not withdrawn
   * (they name that build only: an update to another version or entry hash gets none of them; a reinstall of the
   * very same build keeps the grants its earlier install consent gave).
   */
  granted?: string[];
  grantError?: string;
  /** (api-types 0.230.0, crew#1703) The pack's skills the daemon skills root now holds (only those written; a
   *  `skillsError` names any that were not). Absent when there is none. */
  skills?: InstalledPackSkill[];
  /** (api-types 0.230.0, crew#1703) The presets written for the pack's blocks. Absent when it ships none. */
  presets?: string[];
  /** (api-types 0.230.0, crew#1703) Installed, but the skills root could not be published, so workers do not get the
   *  new skills yet: the reason, and what to do (publish from Skills once it is fixed). */
  skillsError?: string;
  /** (api-types 0.230.0, crew#1703) An update that no longer ships some of the pack's skills or blocks: what it
   *  switched off and deleted. Absent when the update dropped none. */
  withdrawn?: PackWithdrawn;
}

/** (api-types 0.230.0, crew#1703) What a pack's removal or update withdrew. */
export interface PackWithdrawn {
  /** Pack skills switched off: workers stop getting them (they stay in the skills root, and an install of the
   *  pack switches them back on). */
  skills: string[];
  /** Presets deleted (only those still carrying the pack's stamp). */
  presets: string[];
  /** Some could not be withdrawn: which, and why. */
  error?: string;
}

/** `DELETE /editors/:id` → 200. */
export interface RemoveEditorResponse {
  removed: true;
  id: string;
  /** (api-types 0.230.0, crew#1703) The pack's last editor was removed: the pack's skills and presets this
   *  withdrew. Absent when the pack added none, or another of its editors is still installed. */
  withdrawn?: PackWithdrawn;
}

/**
 * Crew's editor routes emit this `/ws` frame after an install, update, removal or successful grant
 * edit (an unchanged grant list still emits). An open host for `id` must re-read
 * `GET /editors/:id/grants` and call `setGrants`; a 404 means drop every grant. The installed build's
 * version and hash accompany install, update and grant frames; removal frames carry neither.
 * An install or update emits even when the ledger edit fails, because the installed build changed.
 * Governance rule writes outside the editor routes, including `POST /governance/rules` changes to
 * EDITOR-GRANTS or EDITOR-BUILTIN, do not emit this frame.
 */
export interface EditorGrantsChangedFrame {
  type: 'editorGrantsChanged';
  id: string;
  version?: string;
  sha256?: string;
  reason: 'install' | 'update' | 'removed' | 'grant';
}

/** What the install-time conformance run found (garden `scripts/editor/conformance.py`). */
export interface EditorConformanceSummary {
  ok: boolean;
  at: string;
  /** Per editor: the version and entry sha256 the run tested (an install requires both to be the installed ones). */
  editors: Array<{ id: string; version: string; sha256: string; ok: boolean; cases: Record<string, { ok: boolean }>; gaps: string[] }>;
  /** Per run plugin (CS7), same row shape as `editors`: the run-plugin cases (r0-r5) it was judged on. */
  plugins?: Array<{ id: string; version: string; sha256: string; ok: boolean; cases: Record<string, { ok: boolean }>; gaps: string[] }>;
  /** Set when the run could not happen (no headless browser, no garden with the runner). */
  error?: string;
}

/** `POST /editors` → 422 when the conformance run failed or could not run (fail closed). */
export interface InstallEditorNotConformant {
  code: 'editor_not_conformant' | 'conformance_unavailable';
  error: string;
  check: PackCheckResult;
  conformance: EditorConformanceSummary;
}

/** One finding of garden's `pack check --json`. */
export interface PackCheckFinding {
  level: 'error' | 'warn';
  code: string;
  message: string;
  path?: string;
}

/** The verdict of garden's `pack check --json` (the fail-closed gate every install runs first). */
export interface PackCheckResult {
  ok: boolean;
  errors: PackCheckFinding[];
  warnings: PackCheckFinding[];
}

/**
 * `POST /editors` → 409 (api-types 0.230.0, crew#1703): the pack passed garden's gate and also ships skills or
 * blocks, so the install asks for one consent first. This is what the person approves: the editors' permissions,
 * the run plugins' topics, the blocks, and the skills with the key each is installed under. Install again with
 * `approve: { skills, blocks, digest }`, where `digest` is this one (optional; it binds the approval to these bytes). Nothing was written. A daemon before crew#1703
 * answered 501 `pack_ships_skills_or_blocks`, which could not be approved. (`third_party_editors_not_available` came
 * before the install surface, when every pack was refused.)
 */
export interface InstallEditorRefusal {
  /** `pack_needs_approval` (409, api-types 0.230.0): the pack also ships skills or blocks, and the install carried no
   *  `approve`; `pack_approval_mismatch` (409): its `approve` is not exactly this list. Nothing was installed.
   *  `pack_ships_skills_or_blocks`: the 501 of a daemon before crew#1703. */
  code: 'pack_needs_approval' | 'pack_approval_mismatch' | 'pack_ships_skills_or_blocks' | 'third_party_editors_not_available';
  error: string;
  check: PackCheckResult;
  /** (api-types 0.230.0) sha256 over the manifest, every skill file and every block's steps as read: the approval
   *  carries it back, so a pack that changed after the person looked is refused (`pack_approval_mismatch`). */
  digest?: string;
  pack: {
    name: string;
    vendor: string;
    version: string;
    editors: Array<{ id: string; title: string; version: string; kinds: string[]; permissions: Array<{ id: string; why: string }> }>;
    blocks: Array<{ id: string; label: string; produces_kind: string; skills: string[] }>;
    /** The pack's skill directories, approved together with its editors and blocks. */
    skills: string[];
    /** (api-types 0.230.0) Each skill's pack name and the key it would be installed under, so the person recognises it. */
    installedSkills?: InstalledPackSkill[];
    /** (api-types 0.230.0) Its run plugins and the topics each asks to hear (the install grants them). */
    plugins?: Array<{ id: string; title: string; version: string; observe: Array<{ topic: string; why: string }> }>;
    /** (api-types 0.230.0) Skill keys and preset names an earlier install of this pack added, which this one replaces. */
    replaces?: string[];
  };
}

/** `POST /editors/:id/enabled` body (human-only). */
export interface SetEditorEnabledBody {
  enabled: boolean;
}

/**
 * `POST /editors/:id/grants` body (HUMAN-only; F37): allow or revoke one permission the editor declares,
 * for the build the person was shown: `version` and `sha256` (from `EditorGrantsResponse`) must still be
 * the installed build, else 409 `build_changed` and nothing is written. Allow writes that build's token
 * (crew builds it from its own record) into the `EDITOR-GRANTS` ledger, for every project; revoke drops
 * every token of that editor and permission. `mcp.session` is refused (409 `install_only`: its install
 * consent grants it). Under `auth=off`, a request carrying a bearer that is a governed unit's token is refused
 * (403 `seat_token`; 503 when crew cannot tell); under `auth=required` such a token is no identity (401).
 * An install, update or removal of the editor withdraws every grant it had: it asks again.
 * Answers the decided set after the write (`EditorGrantsResponse`); `project` scopes only that answer.
 */
export interface SetEditorGrantBody {
  permission: EditorPermission | string;
  allow: boolean;
  /** The version of the build the person was shown. */
  version: string;
  /** The entry hash of the build the person was shown (64 hex). */
  sha256: string;
  project?: string;
}

/** One decided permission (the engine's `evaluate_editor_grants`, EP-K1). */
export interface EditorGrant {
  permission: EditorPermission | string;
  decision: 'allow' | 'ask' | 'deny';
  /** The steering rules that decided it. */
  ruleIds: string[];
  /** The ledger entry an operator's "allow" adds to `EDITOR-GRANTS.excludes` (`editor:<id>@<version>#<sha256>/<permission>`). */
  token: string;
}

/**
 * `GET /editors/:id/grants?project=` (operator+): the engine's decided set for this editor's version
 * and hash (a changed hash is a new token and asks again), deny dominating. The host fetches it
 * before `host.hello` and on every settings/rule change, and enforces it on every request.
 */
export interface EditorGrantsResponse {
  editorId: string;
  version: string;
  sha256: string;
  project: string | null;
  firstParty: boolean;
  grants: EditorGrant[];
}

/** (core#820) One file or directory a consent choice would write, as the install's dry run
 *  resolved it on the daemon host (`awaitingHuman.writeTargets`). */
export interface ConsentWriteTarget {
  path: string;
  /** What the file is ("claude MCP config"). */
  what: string;
  /** The CLI it configures, when it is a CLI's file. */
  cli?: string;
  /** The path is the operator's OWN (outside every program-owned root). */
  operatorOwned: boolean;
}

// ── Project aggregates (crew#371; GET /projects/:id/{requirements,domain,coverage}) ──────────────
/** Each `crew.repo` member is one row, never dropped: `ok`, `absent` (nothing generated or indexed
 *  yet), `error`, or `dangling` (a member whose registry record is gone). `reason` says why for
 *  every state but `ok`. */
export type ProjectAggregateRowState = 'ok' | 'absent' | 'error' | 'dangling';

export interface ProjectAggregateRowBase {
  repo: { id: string; name: string | null };
  state: ProjectAggregateRowState;
  reason?: string;
}

export interface ProjectAggregateTotals {
  repos: number;
  ok: number;
  absent: number;
  errors: number;
  dangling: number;
}

/** One repo's part of `GET /projects/:id/requirements`. */
export interface ProjectRequirementsRow extends ProjectAggregateRowBase {
  /** Requirements matching the query in this repo (`0` unless `ok`). */
  total: number;
  /** This repo's whole corpus (`0` unless `ok`). */
  corpus: number;
  orphanedOverrides: number;
  /** This repo's part of the requested window; `[]` when the window lies in other repos. */
  items: RequirementSummary[];
}

/**
 * `GET /projects/:id/requirements?q&risk&category&domain&offset&limit` (crew#371): the same query as
 * `GET /repos/:id/requirements`, over every repo of the project. `offset`/`limit` (max 200) page a
 * GLOBAL window over the repos in membership order; each row's `total` says how many of its
 * requirements match. The synthesized `default` project has no members (empty rows).
 */
export interface ProjectRequirementsResponse {
  projectId: string;
  totals: ProjectAggregateTotals & { total: number; corpus: number };
  offset: number;
  limit: number;
  rows: ProjectRequirementsRow[];
}

/** One domain of a repo's `requirements_graph.json`, summarised. */
export interface ProjectDomainSummary {
  name: string;
  description: string | null;
  requirements: number;
  entities: number;
}

export interface ProjectDomainRow extends ProjectAggregateRowBase {
  domains: ProjectDomainSummary[];
}

/** `GET /projects/:id/domain` (crew#371): per-repo domain summaries and the merged domain list.
 *  Full graphs stay on `GET /repos/:id/domain-graph`; coverage is `GET /projects/:id/coverage`. */
export interface ProjectDomainResponse {
  projectId: string;
  totals: ProjectAggregateTotals & { domains: number; requirements: number; entities: number };
  merged: Array<{ name: string; repoIds: string[]; requirements: number; entities: number }>;
  rows: ProjectDomainRow[];
}

export interface ProjectCoverageRow extends ProjectAggregateRowBase {
  /** The repo's report WITHOUT `unaccounted_nodes` (their count is `unaccounted`; the list is on
   *  `GET /governance/coverage?repo=`). `null` unless `ok`. */
  report: Omit<CoverageReport, 'unaccounted_nodes'> | null;
}

/** `GET /projects/:id/coverage` (crew#371): each repo's own coverage report; `totals.coverage` is
 *  sum(resolved) / sum(behavior_bearing) over the `ok` rows, `null` when that is 0/0. */
export interface ProjectCoverageResponse {
  projectId: string;
  totals: ProjectAggregateTotals & { behavior_bearing: number; resolved: number; coverage: number | null };
  rows: ProjectCoverageRow[];
}

// ── Product compose (crew#372; POST /projects/:id/product/compose) ──────────────────────────────
/**
 * Draft epics → features → stories from selected requirements of the project (at most 40). The
 * daemon re-reads each one from its repo's artifact (an unknown or foreign ref is a 400 naming it,
 * nothing launched) and launches a governed run through `POST /runs`: a `produce` draft step, then
 * a `critique` evaluator (step id `review`) with an unconditional human gate; `deliver: "none"`. The
 * run has no repository, so no step carries a validator pin (F34). The draft ends with one fenced JSON
 * plan `{epics:[{title, features:[{title, requirementRefs:[{repoId,key}], stories:[{title,
 * acceptance:[…]}]}]}]}`. `POST /runs`' own refusals are relayed with their status.
 */
export interface ProductComposeBody {
  requirements: Array<{ repoId: string; key: string }>;
  /** The operator's steer for the draft (≤ 500 chars). */
  instructions?: string;
  /** (api-types 0.192.0) As {@link LaunchRunBody.shape}: must name a card option whose launch is `compose`; its compose
   *  level (`epics` · `stories` · `tasks`) decides how far down the draft goes. */
  shape?: LaunchShape;
  /** (api-types 0.234.0, crew#1884) A person's stand-in choice for this draft, as `LaunchRunBody.standIns`; the
   *  `standInReview: 'always'` setting applies as on any launch. (api-types 0.235.0) A person's compose on a short roster
   *  with no consent answers `409 stand_in_choice` (as `POST /runs` does) and is sent again with this; an agent or
   *  system caller is never asked. A chat Backlog job's compose asks it on the card. */
  standIns?: true;
}

/** `POST /projects/:id/product/compose` 202. */
export interface ProductComposeResponse {
  runId: string;
  /** How many requirements the draft was handed. */
  requirements: number;
}

// ── Product publish (api-types 0.229.0, wicked-crew#372; /projects/:id/product/publish) ─────────────
/**
 * `POST /projects/:id/product/publish` (a person at operator trust). Publishes a finished compose run's plan as GitHub
 * issues in a repository linked to the project itself as a tracker (`owner/repo`, or `<source>:owner/repo` when two
 * sources link it). Three modes:
 * - no `confirm`, no `resolve`: the card and its `publishHash`; nothing is sent;
 * - `confirm` = the card's `publishHash`: the items not yet created are created in order, each journaled before and
 *   after it is sent and read back right after it is created; the answer's publication reads back each created issue
 *   whose last `ok` read-back is older than 60 s (wicked-crew#1911);
 * - `resolve`: a person settles one `unsure` item: `issue: N` = it was created as #N (crew reads #N and records it only
 *   when its title and body are the approved ones), `issue: null` = it was not created (a later confirm creates it).
 *
 * Refusals (`{error, code}`; each sends nothing, except a `journal_unreadable` answered after a confirm has sent: GitHub may
 * then hold some of the issues, and GET answers `journal_unreadable` too until the journal is repaired): 400 `bad_request`; 403 `publish_human_only`; 404
 * `project_not_found` · `run_not_found` · `repo_not_linked`; 409 `not_a_compose` (no compose facts for this run on
 * this project: a run composed before publishing shipped; compose again) · `compose_unverified` (the run's draft or
 * review step is not the one Compose launched, and not a plan a person edited at its gate either (wicked-crew#1902: such
 * a plan publishes, its card's `edited` says so); a step whose kind, review or amendments changed, a gate edit that
 * carried a note, or a change crew cannot prove was a person's edit at the gate, each in plain words; `detail` names
 * what differs) · `run_not_finished` · `plan_unreadable` (the reason names the item) · `ambiguous` ·
 * `card_changed` (with the fresh `card` and `publishHash`) · `publication_differs` (this run was already published to
 * that repository with other content; with its `publication`) · `write_tool_off` · `credential_unpinned` ·
 * `unresolved` (with the `publication`) · `journal_unreadable` · `in_progress` (this daemon is sending or resolving it) · `not_unsure` · `resolve_differs`;
 * 503 `registry_unavailable` · `source_unavailable` · `journal_unavailable`. Audited `product.publish` and
 * `product.publish.resolve`.
 *
 * (api-types next, wicked-crew#1901) A Jira project linked to the project itself is a target too: `repo` names it as
 * `KEY@<cloudId>` (or `<source>:KEY@<cloudId>`), the `repo` of its entry in `targets`. Each item becomes one Jira issue:
 * an epic the project's Epic type, a feature a standard type under it (Story, else Task), a story the project's subtask
 * type under its feature, each linked by Jira's `parent` field. `resolve.issue` is then the issue key (`PROJA-12`).
 * More refusals for Jira: 409 `write_tool_shape` (the saved `createJiraIssue` does not take an argument publishing
 * needs) · `issue_type_missing` (the project has no type for a level the plan has) · `read_tool_off` (no saved,
 * switched-on `getJiraIssue` to read the issues back).
 */
export interface ProductPublishBody {
  runId: string;
  repo: string;
  confirm?: string;
  resolve?: { key: string; issue: number | string | null };
}

/**
 * One issue a publication creates. `key` is positional (`e1`, `e1.f2`, `e1.f2.s3`), in depth-first order, a parent
 * before its children. `body` is crew's text and ends with a footer naming the run and the key; `{{parent}}` in it
 * becomes `#<number>` of the parent's issue when it is sent (show it as the parent's key until then).
 */
export interface PublishItem {
  key: string;
  kind: 'epic' | 'feature' | 'story';
  title: string;
  body: string;
  parentKey: string | null;
  /** (api-types next, wicked-crew#1901) Jira only: the issue type it is created as (the project's own name for it). */
  issueType?: string;
}

/** What a confirm would create, where, and as whom. */
export interface ProductPublishCard {
  runId: string;
  projectId: string;
  /** `owner/repo`, lower-cased. */
  repo: string;
  /** The tracker source it posts through. */
  source: string;
  /** The GitHub account it posts as. */
  identity: string;
  items: PublishItem[];
  /**
   * (wicked-crew#1902) Present when a person edited the compose's plan at its gate: the draft and/or the review ran
   * steps that edit changed, and `planRev` is the accepted plan revision the edited step(s) ran under (a step the edit
   * left alone may have run under an earlier one, with the same text). Absent for a plan published as Compose launched
   * it. A person sees it on the card, and it is part of the hash they confirm.
   */
  edited?: { planRev: number };
  /**
   * (api-types next, wicked-crew#1901) `jira` for a Jira project: `repo` is then `KEY@<cloudId>`, `site` the site's host
   * (`acme.atlassian.net`, or its cloudId when it was linked without one) and `identity` the Atlassian account id it
   * posts as. Absent for GitHub.
   */
  system?: 'jira';
  site?: string;
}

/**
 * One item of a publication now. `state`: `created`; `sending` (this daemon is sending it right now); `not_sent` (refused
 * before it was sent); `unsure` (crew cannot tell whether GitHub created it: resolve it); `absent` (a person said it was
 * not created); `missing` (planned, never sent). `readBack`: `ok` = the issue's title and body as GitHub's MCP server
 * shows them are the approved ones; `differs`; `unreadable` (the read failed, a deleted issue included); `null` for an
 * item that is not created, and for a created issue crew has not read back yet (not checked yet; wicked-crew#1919). An edit made only of characters that server strips is invisible to it. (wicked-crew#1911) When crew reads:
 * a send reads each issue back right after creating it; an `ok` read-back is not read again for 60 s, and one that differs
 * or was unreadable is read again on each answer. While any publication is being sent or resolved in the daemon, a GET or a
 * card reads nothing from GitHub and answers the last read-back whatever its age, or `null` for an issue not read yet;
 * so an edit made on GitHub shows within 60 s of the last read, or after the send ends.
 */
export interface PublicationItemState {
  key: string;
  kind: 'epic' | 'feature' | 'story';
  title: string;
  state: 'created' | 'sending' | 'not_sent' | 'unsure' | 'absent' | 'missing';
  number: number | null;
  url: string | null;
  readBack: 'ok' | 'differs' | 'unreadable' | null;
  /** Why it is `not_sent` or `unsure`. */
  why?: string;
  /**
   * (api-types next, wicked-crew#1901) Jira only: the issue key it was created as (`number` is then `null`). Its
   * `readBack` is `ok` when Jira shows the approved summary and a description with the same words (letters and digits,
   * links aside: markup and escapes are the server's conversion to and from ADF), and, when Jira answers its full view
   * (one that names the issue type), the approved issue type and parent. The Atlassian v2 server's compact view leaves
   * both out (atlassian-mcp-server#256); then they are not judged.
   */
  ref?: string;
}

/** One run published to one repository. `published`: every item `created` and read back `ok`. */
export interface PublicationState {
  /** (api-types next, wicked-crew#1901) `jira` for a Jira project (`repo` is `KEY@<cloudId>`); absent for GitHub. */
  system?: 'jira';
  repo: string;
  source: string;
  publishHash: string;
  items: PublicationItemState[];
  published: boolean;
}

/** `POST /projects/:id/product/publish` 200. `done: true` = the attempt finished; `publication.published` is the verdict. */
export type ProductPublishResponse =
  | { done: false; card: ProductPublishCard; publishHash: string; publication: PublicationState | null }
  | { done: true; card: ProductPublishCard; publication: PublicationState };

/**
 * `GET /projects/:id/product/publish/:runId` (a person at operator trust): whether the run can be published now
 * (`publishable.ok: false` carries the same `code` and plain-words `error` a POST would answer, so a client shows it
 * before the click; a tracker registry that cannot be read is 503 `registry_unavailable`, never an empty `targets`), the project's own GitHub repositories, and every publication of the run, each read back as `PublicationItemState` says.
 */
export interface ProductPublicationsResponse {
  runId: string;
  publishable: { ok: true; items: number } | { ok: false; code: string; error: string };
  /**
   * (api-types next, wicked-crew#1901) A Jira project has `system: 'jira'`, a `label` to show (`PROJA on
   * acme.atlassian.net`) and its own `publishable`: the plan judged by Jira's text rules (a summary of at most 255
   * characters, for one). The top-level `publishable` is GitHub's, as before.
   */
  targets: Array<{ repo: string; source: string; system?: 'jira'; label?: string; publishable?: { ok: true; items: number } | { ok: false; code: string; error: string } }>;
  publications: PublicationState[];
}

// ── learn schedules (DES-learn-workflow §5) ────────────────────────────────────────────────────

/** A learn schedule's last outcome: `launched` while its run is open; `refused` = the launch failed. */
export type LearnScheduleOutcome = 'launched' | 'refused' | 'completed' | 'failed' | 'cancelled';

/** One learned topic's refresh schedule (`GET /learn/schedules`). `id` = `<repoRef>:<slug>`. */
export interface LearnSchedule {
  id: string;
  repoRef: string;
  /** The topic's directory under `.wicked/knowledge/`. */
  slug: string;
  /** The topic in plain words (the refresh run's intent names it). */
  topic: string;
  projectId?: string;
  /** Interval, 24..2160 hours. */
  everyHours: number;
  enabled: boolean;
  /** ISO-8601. Missed intervals coalesce into one launch. */
  nextDueAt: string;
  lastRunId: string | null;
  lastRunAt: string | null;
  lastOutcome: LearnScheduleOutcome | null;
  /** Consecutive refused launches (backoff = min(2^failures, 24) h). */
  failures: number;
  lastError: string | null;
  /** The git tree id of `.wicked/knowledge/<slug>` last indexed into estate (null = never). */
  indexedTree: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LearnSchedulesResponse {
  schedules: LearnSchedule[];
}

/** `PUT /learn/schedules/:id` (`:id` must equal `<repoRef>:<slug>`). */
export interface LearnSchedulePutBody {
  repoRef: string;
  slug: string;
  topic: string;
  everyHours: number;
  enabled?: boolean;
  projectId?: string;
}

/** One learned topic of a repository (`GET /learn/topics?repoRef=`), read from `.wicked/knowledge/<slug>/`. */
export interface LearnTopic {
  slug: string;
  title: string;
  kind: 'topic' | 'event';
  /** topic.json `refreshed_at` (else `created_at`), ISO-8601; null when absent. */
  refreshedAt: string | null;
  claims: { active: number; superseded: number; contradicted: number; retired: number };
  /** The oldest `last_verified` among active claims (ISO-8601), null when none. */
  oldestVerifiedAt: string | null;
  /** Active claims not re-verified within the staleness window (2 intervals when scheduled, else 60 days). */
  staleActive: number;
  /** Distinct source URLs across the ledger. */
  sources: number;
  /** A plain-words reason a file could not be read, else null. */
  problem: string | null;
}

export interface LearnTopicsResponse {
  repoRef: string;
  topics: LearnTopic[];
}

// ── workflow schedules + the run review (DES-RUNS-REVIEW-001) ─────────────────────────────────
// `/api/v1/schedules`: any workflow on a cadence (the default entry reviews recent work every 48 h).
// `/api/v1/insights`: every review of recent work, its numbers and what happened to each recommendation.

/** A schedule's last outcome: `launched` while its run is open; `refused` = the launch failed. */
/** `launching` = the run id is reserved and the engine is being asked; it holds the slot across a restart. */
export type ScheduleOutcome = 'launching' | 'launched' | 'refused' | 'completed' | 'failed' | 'cancelled' | 'skipped';

/** One workflow schedule (`GET /schedules`). */
export interface WorkflowSchedule {
  /** Kebab-case; the default entry is `review-recent-work`. */
  id: string;
  workflow: string;
  /** Interval, 24..2160 hours. */
  everyHours: number;
  enabled: boolean;
  /** Projects the run covers; empty = all. */
  projectIds: string[];
  repoRef: string | null;
  problem: string | null;
  /** ISO-8601. Missed intervals coalesce into one launch; a schedule whose last run is open is skipped. */
  nextDueAt: string;
  lastRunId: string | null;
  lastRunAt: string | null;
  lastOutcome: ScheduleOutcome | null;
  /** Why the last attempt was skipped or refused, in plain words; null after a launch. */
  lastNote: string | null;
  /** Consecutive refused launches (backoff = min(2^failures, 24) h). */
  failures: number;
  createdAt: string;
  updatedAt: string;
  /** The `review-recent-work` schedule only: the latest review's date and outcome. */
  lastReview?: { runId: string; launchedAt: string; endedAt: string | null; status: InsightsReviewStatus } | null;
  /** (api-types 0.215.0, crew#1578) Set while the last run waits on a person and due times are being skipped: the
   *  schedule never cancels it, and says so. `null` (or absent, before 0.215.0) when nothing blocks it. */
  blocked?: ScheduleBlocked | null;
  /** (api-types 0.224.0, crew#1837) The person accepted reduced assurance for this schedule: when every seat that could
   *  review the work ran some of it (a one-seat daemon), one of them does, said in its brief and on the run. Absent
   *  before 0.224.0 (= false). */
  reducedAssurance?: boolean;
  /** (api-types 0.224.0, crew#1837) Present when the last start was refused because every seat that could review the
   *  work ran some of it: accepting reduced assurance (`PUT` with it, or Run it now with this body) lets it run. */
  retryWith?: { reducedAssurance: true };
}

/** (api-types 0.215.0, crew#1578) A schedule held by its last run waiting on a person. */
export interface ScheduleBlocked {
  reason: 'awaiting_human';
  runId: string;
  /** ISO-8601: when the schedule first saw the run waiting (within one sweep of the gate's arrival). */
  since: string;
  /** Due times skipped while it waits (0 until one comes due). */
  missedDue: number;
  /** The gate to open. */
  target: { kind: 'run'; runId: string };
  /** One sentence for the row: "blocked: the last run <id> is waiting for you since <time>; N due times skipped". */
  detail: string;
}

export interface SchedulesResponse {
  schedules: WorkflowSchedule[];
}

/** `PUT /schedules/:id` (human-only). */
export interface SchedulePutBody {
  workflow: string;
  everyHours: number;
  enabled?: boolean;
  projectIds?: string[];
  repoRef?: string | null;
  problem?: string | null;
  /** (api-types 0.224.0, crew#1837) Accept (true) or withdraw (false) reduced assurance; absent keeps it. */
  reducedAssurance?: boolean;
}

/** (api-types 0.224.0, crew#1837) `POST /schedules/:id/run` body, optional. `reducedAssurance: true` is the person
 *  accepting it: kept on the schedule (audited `schedule.saved`), so its own runs take it too. */
export interface ScheduleRunBody {
  reducedAssurance?: true;
}

/** `POST /schedules/:id/run` ("Run it now", human-only): 409 when its last run is still going or another run works.
 *  A review every eligible seat took part in answers 409 `code: "no_independent_reviewer"` with `excluded` (the seats)
 *  and `retryWith: { reducedAssurance: true }` (api-types 0.224.0, crew#1837). */
export interface ScheduleRunResponse {
  runId: string;
  schedule: WorkflowSchedule;
}

export type InsightsMetricId =
  | 'pass_rate'
  | 'override_rate'
  | 'unresolved_rate'
  | 'time_to_pr'
  | 'floor_minutes'
  | 'wait_on_people'
  | 'spend'
  | 'retries'
  /** (api-types 0.149.0, power mode) Power runs whose rigor rose after their intake QE plan sized them. */
  | 'rigor_raised';
/** `too-few` = below the minimum sample (n < 5) in the window or the baseline: no trend is called. */
export type InsightsVerdict = 'too-few' | 'no-change' | 'improved' | 'regressed';
export type InsightsRecommendationKind = 'steering-rule' | 'memory' | 'setting' | 'issue' | 'resolve-stale';
export type InsightsReviewStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface InsightsInterval {
  lo: number;
  hi: number;
}

/** A sample: a rate (Wilson 95 % interval) or a median (bootstrap 95 % interval, with p75/p90). */
export interface InsightsSampleStat {
  n: number;
  value: number | null;
  interval: InsightsInterval | null;
  p75?: number | null;
  p90?: number | null;
}

export interface InsightsMetricDef {
  id: InsightsMetricId;
  label: string;
  kind: 'rate' | 'median';
  unit: 'ratio' | 'minutes' | 'usd' | 'count';
  higherIsBetter: boolean;
}

export interface InsightsRecommendation {
  /** `<review run id>:<candidate id>`. */
  id: string;
  candidate: string;
  kind: InsightsRecommendationKind;
  title: string;
  evidence: {
    line: string;
    runs: Array<{ id: string; title: string }>;
    metric?: InsightsMetricId;
    segment?: string;
    n: number;
    value?: number | null;
    baseline?: number | null;
    interval?: InsightsInterval | null;
  };
  expectedEffect: string;
  confidence: 'high' | 'medium' | 'low';
  /** What evidence would change our mind. */
  changeMind: string;
  /** Crew's ranking key: runs affected + hours at stake + dollars at stake. */
  impact: number;
  basis: 'notable' | 'pattern';
  action: {
    setting?: string;
    issue?: { repoRef: string | null; title: string; body: string };
    runs?: string[];
    proposal?: { kindType: string; content: string; severity?: string };
  };
  state: 'new' | 'accepted' | 'dismissed';
  reason: string | null;
  decidedAt: string | null;
  /** The approve-queue proposal filed for a steering-rule or memory recommendation. */
  proposalId: string | null;
  proposalError: string | null;
}

export interface InsightsReview {
  runId: string;
  trigger: 'schedule' | 'manual';
  scheduleId: string | null;
  launchedAt: string;
  endedAt: string | null;
  status: InsightsReviewStatus;
  window: { startMs: number; endMs: number };
  baselineWindows: Array<{ startMs: number; endMs: number }>;
  projectIds: string[];
  summary: string | null;
  /** false = the seat wrote no usable report; crew's own wording is shown, labelled "not interpreted". */
  interpreted: boolean;
  totals: Record<string, number> | null;
  /** The all-runs metrics of this review: one point per metric on the trend lines. */
  series: Array<{ metric: InsightsMetricId; window: InsightsSampleStat; baseline: InsightsSampleStat; verdict: InsightsVerdict }>;
  /** What got better, and what is working. */
  improvements: Array<{ metric: InsightsMetricId; segment: string; line: string }>;
  regressions: Array<{ metric: InsightsMetricId; segment: string; line: string }>;
  /** At most five, ranked by impact. */
  recommendations: InsightsRecommendation[];
  watching: Array<{ id: string; title: string; line: string }>;
  error: string | null;
}

/** `GET /insights`: the review history, newest first. */
export interface InsightsResponse {
  reviews: InsightsReview[];
  /** Recommendations nobody has accepted or dismissed yet, across the history. */
  newRecommendations: number;
  running: boolean;
  lastReview: { runId: string; launchedAt: string; endedAt: string | null; status: InsightsReviewStatus } | null;
  metrics: InsightsMetricDef[];
  /** Below this n no trend is called. */
  minSample: number;
}

/** What studio opens on Accept: the proposal (approval stays in the approve queue), a settings section, a
 *  prefilled new-issue page, or the runs list filtered to these runs. */
export type InsightsAcceptTarget =
  | { kind: 'proposal'; proposalId: string }
  | { kind: 'settings'; section: string }
  | { kind: 'issue'; repoRef: string | null; title: string; body: string; url: string | null }
  | { kind: 'runs'; runIds: string[] }
  | { kind: 'none' };

/** `POST /insights/recommendations/:id/accept` (human-only). */
export interface AcceptRecommendationResponse {
  recommendation: InsightsRecommendation;
  open: InsightsAcceptTarget;
}

/** `POST /insights/recommendations/:id/dismiss` (human-only). A proposal-backed one rejects its proposal. */
export interface DismissRecommendationBody {
  reason: string;
}

export interface DismissRecommendationResponse {
  recommendation: InsightsRecommendation;
}

// ── MCP inspector bridge (DES-MCP-INSPECTOR-001 §3) ───────────────────────────────────────────
// `/api/v1/mcp-inspect/sessions`: one live connection to an MCP server per session, driven by
// studio's host for an `mcp-server` editor. Start, send and delete are human-only; the log is
// operator-only. No session id, command, URL, env or header value is ever given to the plugin.

/** What to connect to: a server in crew's MCP registry, a stdio command, or an HTTP endpoint. */
export type McpInspectTarget =
  | { server: string }
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | {
      url: string;
      transport?: 'streamable-http' | 'sse';
      headers?: Record<string, string>;
      /**
       * (api-types 0.174.0, DES-APPS-001 §5.2) Every request goes through crew's one dialer. A typed
       * loopback IP literal or `localhost` is reachable as typed (http allowed); a typed private IP
       * literal is reachable over https, and over http only with `plaintext: true` here; a private
       * host NAME needs a range here (a 400 for a range outside loopback/private).
       */
      address?: McpAddressPolicy;
    };

/** `POST /mcp-inspect/sessions` */
export interface McpInspectStartBody {
  target: McpInspectTarget;
}

export type McpInspectState = 'connecting' | 'ready' | 'closed' | 'failed';

/** The server's `initialize` result, secrets scrubbed. */
export interface McpInspectInitialize {
  protocolVersion: string | null;
  serverInfo: { name: string; version: string; [k: string]: unknown } | null;
  capabilities: Record<string, unknown>;
  instructions: string | null;
}

export interface McpInspectSessionView {
  id: string;
  target: {
    kind: 'server' | 'stdio' | 'streamable-http' | 'sse';
    /** A short name: the registry name, the command's basename, or the URL's host. */
    name: string;
    /** The full command line or URL, for the HOST's header only. */
    label: string;
    /** Names only, never values. */
    envNames: string[];
    headerNames: string[];
  };
  state: McpInspectState;
  initialize: McpInspectInitialize | null;
  error: string | null;
  startedAt: string;
  /** The last log sequence number written. */
  lastSeq: number;
}

/** `201` of `POST /mcp-inspect/sessions` */
export interface McpInspectStartResponse {
  session: McpInspectSessionView;
}

/** `POST /mcp-inspect/sessions/:id/rpc` */
export interface McpInspectRpcBody {
  method: string;
  params?: Record<string, unknown>;
}

export interface McpInspectRpcResponse {
  /** The server's JSON-RPC answer (`{ result }` or `{ error: { code, message, data? } }`), secrets scrubbed. */
  response: { result?: unknown; error?: { code: number; message: string; data?: unknown } };
  ms: number;
  /** The answer was over the cap and is cut (the log entry carries the cut text). */
  truncated: boolean;
}

export interface McpInspectLogEntry {
  seq: number;
  /** ISO time. */
  at: string;
  /** `out` = to the server, `in` = from it, `host` = the bridge's own line (state, exit). */
  dir: 'out' | 'in' | 'host';
  kind: 'request' | 'response' | 'notification' | 'stderr' | 'state';
  method?: string;
  rpcId?: string | number;
  /** Round trip, on a response. */
  ms?: number;
  error?: boolean;
  /** The message as JSON (or the stderr text), secrets scrubbed, at most 64 KB. */
  text: string;
  truncated?: boolean;
}

/** `GET /mcp-inspect/sessions/:id/log?after=&wait=` (a long poll) */
export interface McpInspectLogResponse {
  entries: McpInspectLogEntry[];
  /** Pass as `after` next time. */
  next: number;
  /** The oldest sequence still held; entries before it were evicted (a gap). */
  first: number;
  state: McpInspectState;
  error: string | null;
}

// ── Global search (`GET /search`; api-types 0.127.0) ─────────────────────────────────────────────
//
// One query over every major entity the daemon can read, answered grouped by type, ranked, with a
// snippet per hit. The daemon keeps an in-memory text index it builds lazily on the first search
// (off the request path) and keeps current from its own writes and engine frames. A query never
// holds the event loop: it yields while it scans, stops at a hard time budget (`partial: true`)
// and stops early when the client disconnects (a superseded query).

/** The searchable entity types, in the order the daemon answers them. */
export type SearchType = 'run' | 'project' | 'repo' | 'transcript' | 'rule' | 'memory' | 'doc';

/** A half-open `[start, end)` UTF-16 range of matched text inside a hit's `title` or `snippet`. */
export type SearchSpan = [number, number];

/** Where a hit opens. A skin maps each kind to its own address. */
export type SearchTarget =
  | { kind: 'run'; run_id: string; chat_id: string | null }
  | { kind: 'project'; project_id: string }
  | { kind: 'repo'; repo_id: string }
  /** A chat's transcript (a live chat: chat transcripts are kept only while the chat is open). */
  | { kind: 'chat'; chat_id: string }
  /** One unit's captured output (its transcript) inside a run. */
  | { kind: 'unit'; run_id: string; ord: number; chat_id: string | null }
  | { kind: 'rule'; rule_id: string; steering_type: string | null }
  | { kind: 'memory'; memory_id: string; scope: string }
  | { kind: 'doc'; project_id: string; doc: string };

export interface SearchHit {
  type: SearchType;
  /** Unique within `type`. */
  id: string;
  title: string;
  /** The matched ranges in `title`. */
  title_spans: SearchSpan[];
  /** A short window of the matched body text (whitespace collapsed, `…` where cut); `null` when the hit has no body. */
  snippet: string | null;
  snippet_spans: SearchSpan[];
  /** Higher is better; comparable only within one group. */
  score: number;
  /** Unix MILLIS of the entity's last known change, when the daemon knows it. */
  updated_at: number | null;
  project_id: string | null;
  /** The entity's own state word where it has one (a run's status, `retired`, `archived`), else `null`. */
  status: string | null;
  target: SearchTarget;
}

export interface SearchGroup {
  type: SearchType;
  /** Every match the query found in this type (a lower bound when `partial`). */
  total: number;
  /** This page, best first. */
  hits: SearchHit[];
  /** Pass back as `cursor` (with `types=<this type>`) for the next page; `null` on the last page. */
  next_cursor: string | null;
}

/**
 * How much of a type the index holds. `indexing`: the first read of that source is still running
 * (search again shortly); `unavailable`: the source could not be read (`note` says why), so the
 * type was not searched.
 */
export interface SearchSourceState {
  type: SearchType;
  state: 'ready' | 'indexing' | 'unavailable';
  /** Entities of this type the index holds. */
  indexed: number;
  note: string | null;
}

/**
 * `GET /search?q=&types=&limit=&cursor=` → 200.
 *
 * - `q` (required, 2–256 chars after trimming): words (each must match, case-insensitive, anywhere
 *   in a title or body) and `"quoted phrases"`. 400 when missing, too short or too long.
 * - `types`: comma-separated `SearchType`s (default every type). 400 on an unknown type.
 * - `limit`: hits per group, 1–50 (default 5).
 * - `cursor`: a group's `next_cursor`; needs exactly one type in `types` (400 otherwise).
 *
 * Unit transcripts are indexed from a capped head and tail of each output (the full output stays at
 * `GET /runs/:id/units/:unit/output`); the oldest transcripts leave the index first when its text
 * budget is full.
 */
export interface SearchResponse {
  query: string;
  /** One group per searched type with at least one hit, in `SearchType` order. */
  groups: SearchGroup[];
  /** One row per requested type. */
  sources: SearchSourceState[];
  /** The time budget ran out before every type was scanned: totals are lower bounds. */
  partial: boolean;
  took_ms: number;
}

// ── Default evals (DES-DEFAULT-EVALS-001; api-types 0.143.0) ─────────────────────────────────────────────
// `/api/v1/testing/default-evals*`: the system's own judgments (needs-you, floor class, QE verdict, attribution,
// steering firing, recall, prompt routing, normalization) scored against what really happened. One case shape for
// every suite; real, synthetic, combined and model-labelled figures are always reported apart.

/** The inference points (api-types 0.194.0: `shape`, DES-CATALOG-002 §9: detection of the shape of the work). */
export type DefaultEvalSuiteId =
  | 'shape'
  | 'needs-you'
  | 'floor-class'
  | 'qe-verdict'
  | 'attribution'
  | 'steering'
  | 'recall'
  | 'archetype'
  | 'normalization';

export type DefaultEvalCaseSource = 'real' | 'synthetic';

/**
 * Who said what the answer should be. `operator`: the person's choice at a gate (or a ruling); `rule`: a
 * deterministic consistency rule over the case's own evidence; `fixture`: written into a corpus or the generator;
 * `model:<seat>`: a model labelled it because nothing else could. Model labels are reported in their own row and
 * never in the headline (DES §3, determinism).
 */
export type DefaultEvalLabelBy = 'operator' | 'rule' | 'fixture' | `model:${string}`;

/** What the system answered: a class, a set (attribution), or a cluster key (needs-you merge). */
export interface DefaultEvalAnswer {
  label?: string;
  labels?: string[];
  cluster?: string;
}

export interface DefaultEvalObserved extends DefaultEvalAnswer {
  /** The classifier's own confidence in `label`, in [0, 1], when it gives one (calibration). */
  confidence?: number;
  /** `recorded`: read from the run store as the system said it then. `replay`: the current classifier, run now. */
  by: 'recorded' | 'replay';
}

export interface DefaultEvalExpected extends DefaultEvalAnswer {
  by: DefaultEvalLabelBy;
  /** Why this is the answer, in a line (the operator's words, or the rule that fired). */
  why?: string;
}

export interface DefaultEvalCaseEvidence {
  runId?: string;
  ord?: number;
  seq?: number;
  decisionId?: string;
  /** A repo-relative or program-relative file the case was read from (seed cases). */
  file?: string;
}

export interface DefaultEvalCase {
  /** Stable identity: capture is idempotent by it. */
  id: string;
  suite: DefaultEvalSuiteId;
  source: DefaultEvalCaseSource;
  /** The project (or repo, when the run has no project) the case belongs to; `null` when neither is known. */
  project: string | null;
  /** The surface that produced `observed`, when several surfaces answer one question (needs-you). */
  surface?: string;
  /**
   * The canonical input fingerprint: two cases with the same key asked the system the same question. The
   * normalization suite compares observations per key across projects and surfaces.
   */
  inputKey: string;
  /** The case's input, small and scrubbed (no paths, no prompts beyond a title). */
  input: Record<string, unknown>;
  /** `null` when the system's answer is not known yet: a synthetic case waiting on a replay adapter. */
  observed: DefaultEvalObserved | null;
  expected: DefaultEvalExpected;
  evidence?: DefaultEvalCaseEvidence;
  /** A case from the shipped baseline (the 2026-10-27 rig capture and the needs-you ruling), not this daemon's own
   *  run store. Only counted when a run asks for the baseline; always disclosed in the counts. */
  baseline?: true;
}

/** A proportion with its Wilson 95 % interval. `tooFew` when n is below the minimum (DES §6). */
export interface DefaultEvalRate {
  k: number;
  n: number;
  value: number | null;
  lo: number | null;
  hi: number | null;
  tooFew: boolean;
}

export interface DefaultEvalClassScore {
  label: string;
  precision: DefaultEvalRate;
  recall: DefaultEvalRate;
}

export interface DefaultEvalCalibration {
  n: number;
  /** DefaultEvalExpected calibration error over 10 equal-width bins. `null` below the calibration minimum. */
  ece: number | null;
  brier: number | null;
  tooFew: boolean;
}

/** One slice of a suite's cases (real, synthetic, combined, model-labelled, or one project). */
export interface DefaultEvalSliceScore {
  /** Cases in the slice, including those that could not be scored. */
  cases: number;
  /** Cases with no observation (a synthetic case with no replay adapter). Never counted as right or wrong. */
  unscored: number;
  /** DefaultEvalObserved matched expected: exact class, set equality, or the pair agreement for merges. */
  agreement: DefaultEvalRate;
  perClass: DefaultEvalClassScore[];
  /** Set-valued suites (attribution): micro precision / recall over the set members. */
  members?: { precision: DefaultEvalRate; recall: DefaultEvalRate };
  /** Cluster suites (needs-you merge): pairwise precision / recall over "these two are one item". */
  pairs?: { precision: DefaultEvalRate; recall: DefaultEvalRate };
  calibration?: DefaultEvalCalibration;
}

export type DefaultEvalTrend = 'too-few' | 'no-change' | 'improved' | 'regressed' | 'first-run';

export interface DefaultEvalSuiteScore {
  suite: DefaultEvalSuiteId;
  title: string;
  /** Slices that always appear. `model` holds only model-labelled cases; the other three exclude them. */
  real: DefaultEvalSliceScore;
  synthetic: DefaultEvalSliceScore;
  combined: DefaultEvalSliceScore;
  model: DefaultEvalSliceScore;
  /** Per project (cross-project runs only), over real + synthetic. */
  byProject?: Record<string, DefaultEvalSliceScore>;
  /** Per answerer, when several surfaces answer the same question (needs-you). */
  bySurface?: Record<string, DefaultEvalSliceScore>;
  /** Against the last stored run of the same suite and scope, on the combined agreement. */
  trend: { word: DefaultEvalTrend; previous: number | null; previousRunId: string | null };
  /** Plain-words notes the suite must carry (why synthetic is unscored, which adapter is missing, …). */
  notes: string[];
}

/** One input judged differently by place: the normalization drift a cross-project run surfaces. */
export interface DefaultEvalDriftKey {
  inputKey: string;
  suite: DefaultEvalSuiteId;
  /** `project` or `surface`: what differed. */
  axis: 'project' | 'surface';
  /** place → the observed labels there (sorted, distinct). */
  observed: Record<string, string[]>;
  caseIds: string[];
}

export interface DefaultEvalReport {
  id: string;
  createdAt: string;
  /** `null` = every project (a cross-project run). */
  project: string | null;
  suites: DefaultEvalSuiteScore[];
  drift: DefaultEvalDriftKey[];
  counts: { real: number; synthetic: number; modelLabelled: number; unscored: number; baseline: number };
  /** The minimum n a figure needs before it is called (and the calibration minimum). */
  minimums: { rate: number; calibration: number };
}

export interface DefaultEvalSummary {
  id: string;
  createdAt: string;
  project: string | null;
  suites: Array<{ suite: DefaultEvalSuiteId; agreement: number | null; n: number; tooFew: boolean; trend: DefaultEvalTrend }>;
  drift: number;
  counts: DefaultEvalReport['counts'];
}

/**
 * (api-types 0.194.0, DES-CATALOG-002 §9.1) `GET /testing/default-evals/shape-sample?n=50&seed=1`: the audited random
 * sample of shaped launches for a person to label (stratified by card; the same words in the same place counted
 * once; `denominator` = the launches it was drawn from), and how this daemon's launches are labelled so far.
 */
export interface ShapeAuditSampleResponse {
  sample: Array<{ runId: string; place: string | null; card: string; option: string | null; by: 'person' | 'detected'; words: string; corrected: boolean }>;
  denominator: number;
  size: number;
  counts: { 'suggested-accepted': number; selected: number; corrected: number };
}

/** `GET /testing/default-evals/suites`. */
export interface DefaultEvalSuitesResponse {
  suites: Array<{
    id: DefaultEvalSuiteId;
    title: string;
    /** Crew can run the current classifier on a case's input (so synthetic cases are scored). */
    replay: boolean;
    /** The generator makes synthetic cases for it. */
    synthetic: boolean;
    /** Why it cannot replay, when it cannot. */
    note: string | null;
  }>;
}

/** `POST /testing/default-evals/run` body. `project`: one project (or repo) id, or `"all"` (the default). */
export interface RunDefaultEvalsBody {
  project?: string;
  suites?: DefaultEvalSuiteId[];
  /** Count the shipped baseline cases too (the 2026-10-27 rig capture and the needs-you ruling). */
  baseline?: boolean;
}

/** `GET /testing/default-evals`. Newest first. */
export interface ListDefaultEvalRunsResponse {
  runs: DefaultEvalSummary[];
}

/** `GET /testing/default-evals/:id`. */
export interface DefaultEvalDetail {
  report: DefaultEvalReport;
  cases: DefaultEvalCase[];
}

// ── Voice mode, phase 1 (program DES-VOICE; api-types 0.156.0) ─────────────────────────────────────────

/**
 * `GET /voice/status` (and the answer of `POST|DELETE /voice/model`). Speech to text runs on THIS machine:
 * whisper.cpp's CLI plus one model file. Every voice route is the human operator's alone, on loopback
 * (403 `human_operator_only` / `voice_loopback_only`).
 */
export interface VoiceStatus {
  /** Audio is transcribed on this machine and never sent anywhere. Always `true` in phase 1. */
  local: true;
  /** The engine and the model are both here: `POST /voice/transcribe` can run. */
  ready: boolean;
  engine: {
    name: 'whisper.cpp';
    found: boolean;
    /** Where the CLI was found; `null` when it was not. */
    path: string | null;
    /** How to install (or upgrade) it on this platform, when it is missing or too old; else `null`. */
    install: string | null;
    /** (api-types 0.158.0) The version it reports (`--version`); `null` when not found, or too old to report one. */
    version: string | null;
    /** (api-types 0.158.0) New enough for voice (1.8.0 or later, reporting `--version`): a stdin transcription prints
     *  its text and writes no file. An older engine is refused with 409 `voice_engine_outdated`, before any audio. */
    supported: boolean;
  };
  model: {
    /** `base.en`. */
    name: string;
    present: boolean;
    /** The model file's size; `null` when absent. */
    bytes: number | null;
    /** What the consent says before anything is fetched. */
    approxBytes: number;
    /** Where it is fetched from (`huggingface.co/ggerganov/whisper.cpp`). */
    source: string;
    /** A download in progress, or the last one's failure; `null` when none. */
    download: {
      state: 'running' | 'failed';
      receivedBytes: number;
      totalBytes: number | null;
      startedAt: string;
      error: string | null;
    } | null;
  };
}

/** `POST /voice/model`: the person's consent to fetch the model (202 = started; 200 = already here; 409
 *  `voice_download_running`). Audited `voice.model.download_started`. `DELETE /voice/model` removes it. */
export interface PostVoiceModelBody {
  consent: true;
}

/**
 * `POST /voice/transcribe` with an `audio/wav` body (16 kHz mono 16-bit, at most 8 MiB). The audio is held in
 * memory for the call and dropped: never stored, logged or audited. Errors carry `code`:
 * `voice_engine_missing` / `voice_engine_outdated` / `voice_model_missing` (409), `voice_audio_invalid` (400/415),
 * `voice_audio_too_large` (413), `voice_busy` (429: one runs and one waits), `voice_timeout` (504), `voice_failed` (500).
 */
export interface VoiceTranscribeResponse {
  /** The words, one line; empty when nothing was said. */
  text: string;
  ms: number;
  model: string;
}

/**
 * (api-types 0.209.0, studio#1140) `GET /voice/tts` (and the answer of `POST|DELETE /voice/tts`): text to speech on
 * THIS machine, the piper engine (GPL-3.0-or-later, the person's own pip from PyPI, a separate program) and two
 * licence-cleared voices. Nothing is sent off the machine. Same fence as every voice route.
 */
export interface VoiceTtsStatus {
  /** This machine can install it: macOS or Linux (WSL2 counts), arm64 or x86_64, CPython 3.9 to 3.14. `reason` is the plain refusal or the one-line remedy (no Python); `null` when ok. */
  supported: { ok: boolean; reason: string | null };
  python: { found: boolean; path: string | null; version: string | null };
  /** `bytes` (crew#1563): about what installing the engine downloads on this machine, from the committed lock for
   *  its (OS, arch, CPython): the total of the PyPI wheels pip picks there. `null` on an unsupported machine. */
  engine: { found: boolean; version: string | null; bytes: number | null };
  /** Keyed by voice id (`en_US-joe-medium`, `en_GB-cori-high`). */
  voices: Record<string, { installed: boolean; name: string; accent: string; licence: string; bytes: number; source: string }>;
  /** An install in progress (`step` is `engine` or `voice:<id>`), or the last one's failure; `null` when none. */
  install: { state: 'running' | 'failed'; step: string; error: string | null } | null;
}

/**
 * Snooze a Needs-you item (crew#1124, DES-desk-v2 §6 item 6). `GET /desk/snoozes` → {@link DeskSnoozesResponse};
 * `PUT /desk/snoozes/:key` {@link PutDeskSnoozeBody} → {@link DeskSnooze} (audited `desk.need.snoozed`; 400
 * `desk_snooze_invalid` for a time not in the future, more than 7 days ahead, or a key over 200 characters);
 * `DELETE /desk/snoozes/:key` → {@link DeskSnoozeWakeResponse} (audited `desk.need.woken`). Both are on disk before
 * the answer (500 `desk_snooze_unsaved` when the trail could not take them; nothing changed). Setting or ending one
 * is a human operator's (403 `human_operator_only`; an observer token gets the auth boundary's own trust 403). A snooze on
 * an attention item's own key ({@link SystemAttentionItem.snooze}) moves it out of `/system.attention[]` into
 * `/system.snoozed[]` while `until` is ahead and its rank is at most `severity`. Any other key only defers the item on
 * the Desk: the skin brings it back when `until` passes or its rank rises above `severity`.
 */
export interface DeskSnooze {
  /** An attention item's own key ({@link SystemAttentionSnooze.key}), which `/system` reads; else the skin's own id
   *  for the item (a need-row key), opaque to the daemon. */
  key: string;
  /** ISO-8601: when the snooze ends by itself. */
  until: string;
  /** The skin's own rank of the item when it was snoozed (higher is worse), so it can bring the item back when it
   *  gets worse; `null` when not said. */
  severity: number | null;
  /** ISO-8601: when it was snoozed. */
  at: string;
  /** The actor id that snoozed it. */
  by: string;
}

export interface DeskSnoozesResponse {
  /** The snoozes still in force, soonest to end first. */
  snoozes: DeskSnooze[];
}

export interface PutDeskSnoozeBody {
  /** ISO-8601 with an offset; in the future, at most 7 days ahead. */
  until: string;
  /** A whole number 0-1000: the skin's rank of the item, higher is worse. */
  severity?: number;
}

export interface DeskSnoozeWakeResponse {
  key: string;
  /** `false` when no snooze was in force for the key. */
  woken: boolean;
}

/** `POST /voice/tts`: the person's consent and the voices to install (202 = started, with the engine first when missing;
 *  400 `voice_consent_required` / `voice_unknown`; 409 `voice_install_running` / `voice_tts_unsupported`). Audited
 *  `voice.tts.install_started`. `DELETE /voice/tts` removes the engine and voices (audited `voice.tts.removed`). */
export interface PostVoiceTtsBody {
  consent: true;
  voices: string[];
}

/**
 * `POST /voice/speak` → `audio/wav`. The text is normalized (control characters and line breaks removed, piper's
 * `[[ ]]` markup neutralized, at most 2000 characters) and goes to piper on stdin; it is never logged or audited.
 * `GET /voice/tts/sample/:voice` answers one fixed sentence the same way, cached per voice and piper version.
 * Errors carry `code`: `voice_tts_missing` (409: the engine or that voice is not installed, no fallback),
 * `voice_unknown` / `voice_text_empty` / `voice_text_invalid` (400), `voice_busy` (429: one runs and one waits),
 * `voice_timeout` (504), `voice_tts_failed` (500).
 */
export interface PostVoiceSpeakBody {
  text: string;
  /** A voice id from {@link VoiceTtsStatus.voices}. */
  voice: string;
}

/** A section a widget registers in the `voice-dashboard` panel slot (the `panels[]` shape of a run plugin). */
export interface VoicePanelDecl {
  slot: 'voice-dashboard';
  id: string;
  title: string;
  /** 1-99, lower first. */
  order: number;
}

/**
 * A USER-MADE dashboard widget: a declarative plugin (no code, nothing framed) that shows one field of
 * `GET /system` or `GET /diagnostics` as a number or a chart. `metric.path` is a field path:
 * `infra[key=load].details.load1`, `runs.length`, `toReview`.
 */
export interface VoiceWidgetManifest {
  /** `user.<slug>`. */
  id: string;
  title: string;
  version: 1;
  kind: 'metric';
  panels: [VoicePanelDecl];
  metric: {
    source: 'system' | 'diagnostics';
    path: string;
    display: 'number' | 'chart';
    unit?: string;
  };
  createdAt?: string;
}

/** `GET /voice/dashboard`: this person's dashboard (keyed by actor id). `layout: null` = never saved. */
export interface VoiceDashboard {
  /** Widget ids in order: `builtin.<id>` or a user widget's `user.<slug>`. */
  layout: string[] | null;
  widgets: VoiceWidgetManifest[];
  updatedAt: string | null;
}

/** `PUT /voice/dashboard` (at most 24 on the layout, 16 user widgets; every `user.*` on the layout is in `widgets`). */
export interface PutVoiceDashboardBody {
  layout: string[];
  widgets: VoiceWidgetManifest[];
}

// ── Apps (DES-APPS-001 rev 11, slice K2a; api-types 0.172.0) ──────────────────────────────────────
//
// An app is a git repo crew owns under `~/.wicked/apps/<slug>`: `apps.json` (an {@link AppSpec}),
// `queries/<id>.<sql|graphql|json>` (each query's text) and `apps.lock.json` (an {@link AppLock},
// written by crew's check, never by an agent or a person). Every version is one commit on the repo's
// `main`; crew keeps, outside the repo, a RECEIPT per (app, tree) saying how the tree was accepted, and
// only a tree holding one ever runs against a source.

/** The `schema` value of every v1 `apps.json`. */
export type AppSpecSchemaId = 'wicked.apps/v1';

/**
 * `apps.json`, the whole app: pages of components on a 12-column grid, the named queries and actions
 * they bind, the theme and the hosts a link may open. No app code: the `wicked-apps` runtime interprets
 * this document and nothing else (DES §7.1).
 *
 * Identifiers: page and component ids match `^[A-Za-z][A-Za-z0-9_-]{0,63}$` and are unique across the
 * app; query and action ids match `^[a-z][a-z0-9_]{0,63}$` (a query id is a file name, so lower case
 * only) and are unique among queries and among actions. crew refuses an unknown key anywhere in the
 * document, so a field a newer studio writes reaches an older daemon as a refused edit, never as a
 * silently dropped one.
 *
 * The whole document is at most 2 MB of JSON, nests at most 16 deep, holds no list longer than its stated
 * limit (200 for any list not given one) and no object with more than 256 keys, and never uses the key
 * `__proto__`.
 */
export interface AppSpec {
  schema: AppSpecSchemaId;
  /** The app's title (1-120 characters). */
  name: string;
  /** At most 2,000 characters. */
  description?: string;
  theme?: AppTheme;
  /** 1-20 pages; the first is the one an app opens on. */
  pages: AppPage[];
  /** At most 100. */
  queries: AppQuery[];
  /** At most 50. */
  actions: AppAction[];
  /**
   * Exact host names (lower case, no scheme, no port) a link component may open, over https only. The
   * host shows the full URL before opening it (DES §7.1). At most 50.
   */
  linkHosts: string[];
}

/** Colours are `#rrggbb`. */
export interface AppTheme {
  /** `auto` follows the viewer's setting (the default). */
  mode?: 'light' | 'dark' | 'auto';
  accent?: string;
  /** Chart series colours in order (at most 12). */
  palette?: string[];
  density?: 'comfortable' | 'compact';
}

export interface AppPage {
  id: string;
  /** 1-80 characters. */
  title: string;
  /** At most 100 per page. */
  components: AppComponent[];
}

/**
 * A component's place on its page's 12-column grid: column `x` (0-11), row `y` (0-999), `w` columns
 * (1-12, `x + w <= 12`) and `h` rows (1-50). Below 640 px the runtime stacks components by (`y`, `x`).
 */
export interface AppBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What every component carries. */
export interface AppComponentBase {
  id: string;
  box: AppBox;
  /** At most 120 characters; shown above the component. */
  title?: string;
  /** Hidden below 640 px. */
  hideOnPhone?: boolean;
}

export type AppComponent =
  | AppTableComponent
  | AppChartComponent
  | AppKpiComponent
  | AppTextComponent
  | AppFilterComponent
  | AppFormComponent
  | AppButtonComponent
  | AppImageComponent
  | AppLinkComponent;

export type AppComponentType = AppComponent['type'];

/**
 * Where a query or action parameter's value comes from on the page (DES §4 "Binding"):
 *  - `filter.<id>`: the value of filter component `<id>` (a `date-range` filter gives
 *    `filter.<id>.from` and `filter.<id>.to`);
 *  - `form.<field>`: a field of the form the binding sits on;
 *  - `row.<column>`: a column of the row a table's row action was pressed on;
 *  - `url.<name>`: a parameter of the page's URL.
 * Viewer values are never bindings: a parameter declared `from: 'viewer.*'` is filled by the server.
 */
export type AppBindingRef = `filter.${string}` | `form.${string}` | `row.${string}` | `url.${string}`;
// The template type is the shape; crew's grammar is the rule: `filter.<component id>` with an optional
// `.from`/`.to`, `form.<field name>`, `row.<output column>`, `url.<^[A-Za-z_][A-Za-z0-9_]{0,63}$>`.

/** A component reading a query: the query's id, and a binding for any of its parameters. */
export interface AppQueryBinding {
  query: string;
  params?: Record<string, AppBindingRef>;
}

/** A control that runs an action: its label, the action's id, and a binding for any of its parameters. */
export interface AppActionBinding {
  /** 1-60 characters. */
  label: string;
  action: string;
  params?: Record<string, AppBindingRef>;
}

/** How a value is shown. `decimals` is 0-10; a currency names its ISO 4217 code. */
export type AppFormat =
  | { kind: 'currency'; currency: string; decimals?: number }
  | { kind: 'text' | 'number' | 'percent' | 'date' | 'datetime' | 'duration'; decimals?: number };

export interface AppTableColumn {
  /** A declared output column of the table's query. */
  column: string;
  label?: string;
  format?: AppFormat;
}

export interface AppTableComponent extends AppComponentBase {
  type: 'table';
  data: AppQueryBinding;
  /** Shown columns in order; absent = every declared output column. */
  columns?: AppTableColumn[];
  /** A button on every row (at most 4); its parameters may bind `row.<column>`. */
  rowActions?: AppActionBinding[];
  /** Rows per page, 5-500. */
  pageSize?: number;
}

export interface AppChartSeries {
  /** A declared output column of the chart's query. */
  column: string;
  label?: string;
  color?: string;
}

export interface AppChartComponent extends AppComponentBase {
  type: 'chart';
  chart: 'line' | 'bar' | 'area' | 'pie';
  data: AppQueryBinding;
  /** The category (x axis, or pie slice) column. */
  x: string;
  /** 1-12 series; a pie has exactly one. */
  series: AppChartSeries[];
  stacked?: boolean;
}

export interface AppKpiComponent extends AppComponentBase {
  type: 'kpi';
  data: AppQueryBinding;
  /** The column of the first row shown as the figure. */
  value: string;
  format?: AppFormat;
  /** A column of the first row shown as the change beside the figure. */
  delta?: string;
  /** A line under the figure, at most 120 characters ("vs previous 90 days"). */
  caption?: string;
}

/** Author text, always rendered as text (never HTML or markdown). At most 4,000 characters. */
export interface AppTextComponent extends AppComponentBase {
  type: 'text';
  text: string;
  style?: 'heading' | 'body' | 'caption';
}

/** `value` and `label` are at most 200 characters each. */
export interface AppFilterOption {
  value: string;
  label?: string;
}

/** A select filter's choices: a query's columns, or a fixed list of at most 200. */
export type AppFilterOptions =
  | { kind: 'query'; query: AppQueryBinding; value: string; label?: string }
  | { kind: 'values'; values: AppFilterOption[] };

export interface AppFilterComponent extends AppComponentBase {
  type: 'filter';
  filter: 'select' | 'date-range' | 'search';
  label?: string;
  /** `select` only: the choices, from a query (its `value` and optional `label` columns) or a fixed list. */
  options?: AppFilterOptions;
  /** The value before the viewer picks one: a `select`/`search` string, or `{ lastDays }` for a `date-range`. */
  default?: string | { lastDays: number };
}

export interface AppFormField {
  /** `^[a-z][a-z0-9_]{0,63}$`; bound as `form.<name>`. */
  name: string;
  label?: string;
  input: 'text' | 'textarea' | 'number' | 'date' | 'checkbox' | 'select';
  required?: boolean;
  /** `select` only (at most 200). */
  options?: AppFilterOption[];
}

export interface AppFormComponent extends AppComponentBase {
  type: 'form';
  /** 1-30 fields. */
  fields: AppFormField[];
  /** The action the form submits; its parameters bind `form.<name>`. */
  submit: AppActionBinding;
}

export interface AppButtonComponent extends AppComponentBase {
  type: 'button';
  action: AppActionBinding;
}

/**
 * An image carried in the spec: `src` is a `data:image/(png|jpeg|gif|webp);base64,…` URI whose DECODED
 * payload is at most 256 KB (262,144 bytes; the URI itself is about a third longer); `alt` is at most
 * 300 characters. No network images (the frame's CSP has none) and no SVG.
 */
export interface AppImageComponent extends AppComponentBase {
  type: 'image';
  src: string;
  alt: string;
}

/**
 * Where a link goes: another page of the app (with URL parameters bound like a query's), or out to an
 * `https://` URL whose host is in {@link AppSpec.linkHosts} (no credentials, no port).
 */
export type AppLinkTarget = { kind: 'page'; page: string; params?: Record<string, AppBindingRef> } | { kind: 'href'; href: string };

export interface AppLinkComponent extends AppComponentBase {
  type: 'link';
  label: string;
  to: AppLinkTarget;
}

/**
 * A source kind a query reads; it names the text file: `sql` `.sql`, `graphql` `.graphql`, else `.json`.
 * (api-types 0.189.0) `recall` reads the system's KNOWLEDGE (DES-KNOWLEDGE-DATA-001 §9.1) in the app's own project,
 * on the reserved source `estate`: its text is an {@link AppRecallQueryText}. Studio-hosted only: Publish refuses it.
 */
export type AppQueryKind = 'sql' | 'graphql' | 'rest' | 'mcp' | 'crew' | 'recall';

/** A declared output column's type. A value the source cannot confirm is validated on every row (DES §7.2). */
export type AppColumnType = 'string' | 'number' | 'integer' | 'boolean' | 'date' | 'datetime';

export interface AppOutputColumn {
  /** `^[A-Za-z_][A-Za-z0-9_-]{0,127}$` (alias an SQL expression, e.g. `AS order_total`). */
  name: string;
  type: AppColumnType;
  nullable?: boolean;
}

/** `load` (the default; cached 5 s), `every` N seconds (an integer, 15-86,400), or `events` (the built-in `crew` source only). */
export type AppRefresh = { mode: 'load' } | { mode: 'every'; seconds: number } | { mode: 'events' };

/**
 * One parameter, a JSON Schema subset (no `pattern`: an agent-written regular expression would run on
 * the server). Names match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`. `from` makes it VIEWER-BOUND: the server fills
 * it from verified claims and refuses a client value for it, and no component may bind it.
 *
 * Constraints apply to their type only: `format`, `minLength` and `maxLength` to strings, `minimum` and
 * `maximum` to numbers and integers; an `array` takes neither `enum` nor `default`. Bounds are not
 * reversed; lengths count Unicode code points, as JSON Schema does. A `default` and every `enum` value
 * satisfy the whole declaration (a `date` is a real calendar date, years 0001-9999; a `date-time` is
 * RFC 3339 with seconds 00-59, any fraction, `Z` or an offset); strings in a `default` or an `enum` are at
 * most 1,000 and 200 characters. A REQUIRED parameter with neither `from` nor a `default` must be bound at every
 * component that uses its query or action.
 */
export interface AppParamSchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  /** `array` only. */
  items?: { type: 'string' | 'number' | 'integer' };
  format?: 'date' | 'date-time' | 'uuid' | 'email';
  enum?: Array<string | number>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: string | number | boolean;
  description?: string;
  from?: 'viewer.email' | 'viewer.name' | 'viewer.id' | 'viewer.groups';
}

/** A query's or action's parameters: a JSON Schema object (at most 30 properties). */
export interface AppParamsSchema {
  type: 'object';
  properties: Record<string, AppParamSchema>;
  required?: string[];
}

/**
 * A named read (DES §4 "Query"). Its text is `queries/<id>.<ext>` ({@link AppQueryKind}); the browser
 * only ever sends the id and parameter values.
 */
export interface AppQuery {
  id: string;
  /** The source's name in crew's registry, or `crew` (the built-in source). */
  source: string;
  kind: AppQueryKind;
  description?: string;
  params?: AppParamsSchema;
  /** 1-200 declared output columns; the result is projected to exactly these. */
  output: AppOutputColumn[];
  /** REST, GraphQL, MCP and crew (never SQL): where the rows are (a JSONPath subset, e.g. `$.items[*]`). */
  rowPath?: string;
  /** REST, GraphQL, MCP and crew (never SQL): where "another page exists" is read. */
  morePath?: string;
  refresh?: AppRefresh;
  /** A public app may hold only public queries (DES §9.3). */
  public?: boolean;
}

/** A value an action sends: a parameter, a literal fixed by the app (a string of at most 1,000 characters), a viewer claim, or crew's `now` or new uuid. */
export type AppValue =
  | AppParamValue
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'viewer'; claim: 'email' | 'name' | 'id' }
  | { kind: 'crew'; value: 'now' | 'uuid' };

/** A declared parameter of the action. */
export interface AppParamValue {
  kind: 'param';
  name: string;
}

/**
 * An API action (DES §4 "Action"): one REST operation or MCP write tool by its registry tool name, or
 * one GraphQL mutation document with one root field (at most 16 KB of UTF-8).
 */
export interface AppApiAction {
  id: string;
  kind: 'api';
  source: string;
  /** The mutation's single root field is the source stage's check. */
  call: { kind: 'tool'; tool: string } | { kind: 'mutation'; mutation: string };
  /** At most 50. */
  args: Record<string, AppValue>;
  params?: AppParamsSchema;
  /** Shown on the card as "The app says" (at most 500 characters). */
  description?: string;
}

/**
 * A declared Postgres row write (DES §7.4): crew generates the one statement. `table` is
 * schema-qualified (`support.tickets`, plain identifiers); `key` binds every primary-key column to a
 * REQUIRED parameter; `set` is every column for an insert (each key column set from its own key
 * parameter), the changed columns for an update (never a key column), and absent for a delete. Whether
 * the columns are the table's real ones is the source stage's check.
 */
export interface AppRowWriteAction {
  id: string;
  kind: 'row-write';
  source: string;
  table: string;
  op: 'insert' | 'update' | 'delete';
  /** At most 200 columns. */
  set?: Record<string, AppValue>;
  /** 1-16 columns. */
  key: Record<string, AppParamValue>;
  params?: AppParamsSchema;
  description?: string;
}

export type AppAction = AppApiAction | AppRowWriteAction;

/**
 * `apps.lock.json`, written by crew's check and committed with the tree it checked; never by an agent or
 * a person (an edit that names it is refused). It pins what each query and action USES (DES §4):
 * per source the kind, connection descriptor and its hash; per query the hash of its text and its
 * contract hash; per action its declaration hash and contract hash; per upload the snapshot digest.
 * Never a secret, never snapshot bytes. Hashes are lower-case hex SHA-256.
 */
export interface AppLock {
  schema: 'wicked.apps.lock/v1';
  sources: Record<string, AppLockSource>;
  queries: Record<string, AppLockQuery>;
  actions: Record<string, AppLockAction>;
  uploads: Record<string, { digest: string }>;
}

export interface AppLockSource {
  kind: string;
  /** The non-secret connection descriptor (DES §4 "Source"). */
  descriptor: Record<string, unknown>;
  descriptorHash: string;
}

export interface AppLockQuery {
  source: string;
  textHash: string;
  contractHash: string;
}

export interface AppLockAction {
  source: string;
  actionHash: string;
  contractHash: string;
}

/**
 * (api-types 0.176.0, DES-APPS-001 K2b) One argument of a `.json` query text: a declared parameter of the
 * query, or a literal fixed by the app (a string of at most 1,000 characters). Viewer values are declared on
 * the query's parameters (`from`), never here.
 */
export type AppQueryArg = { kind: 'param'; name: string } | { kind: 'literal'; value: string | number | boolean | null };

/**
 * (api-types 0.176.0) `queries/<id>.json` of a `rest` or `mcp` query: one registry tool the person accepted
 * as a read on the source sheet, and its arguments (at most 50, each one of the tool's input properties).
 */
export interface AppToolQueryText {
  tool: string;
  args: Record<string, AppQueryArg>;
}

/**
 * (api-types 0.176.0) `queries/<id>.json` of a `crew` query: one route the built-in crew source reads
 * (`SourceCatalogResponse` of `crew` lists them, e.g. `/runs/:id`), every `:param` of it in `params`, and
 * query-string values in `query`.
 */
export interface AppCrewQueryText {
  route: string;
  params: Record<string, AppQueryArg>;
  query: Record<string, AppQueryArg>;
}

/**
 * (api-types 0.189.0, DES-KNOWLEDGE-DATA-001 §9.1) `queries/<id>.json` of a `recall` query (source `estate`): one
 * read of the knowledge the APP'S project may see (crew computes `visible` from the app's project, never from the
 * request, and re-checks every item before release). `from` names what is read:
 *
 * - `knowledge`: documents, source structure and approved data shapes (estate recall); needs `query`; `source`
 *   keeps only what was derived from that registry source;
 * - `memories`: what the project remembers (estate memory recall, the project's facet); needs `query`;
 * - `steering`: the active steering rules that apply to the project; `query` keeps rules whose statement holds its
 *   words;
 * - `tables`: one registry source's tables as estate holds them (structure, never rows), with each table's approved
 *   data shape (its text says what the table joins); needs `source`, takes no `query`.
 *
 * Rows have the columns of {@link AppRecallColumns} for that `from` (an app's `output` declares a subset, with
 * exactly these types); with `group` they are `key` (string) and `count` (integer) per value of that column instead.
 * `limit` is 1-50 (default 20). Text from a source's structure is marked `untrusted`.
 */
export interface AppRecallQueryText {
  from: AppRecallFrom;
  /**
   * The words recalled: a literal of 1-200 characters, or the query's ONE parameter (a string, never viewer-bound:
   * no `from`), which a search filter binds.
   */
  query?: AppQueryArg;
  /** A registry source name (`tables`: required; `knowledge`: optional). */
  source?: string;
  group?: 'kind' | 'source' | 'severity';
  limit?: number;
}

export type AppRecallFrom = 'knowledge' | 'memories' | 'steering' | 'tables';

/**
 * (api-types 0.189.0) The columns a `recall` query answers, per `from`, with their types. Every `from` has `title`,
 * `content`, `cite` (where it came from: `memory:<id>`, `rule:<id>`, `src:<source>/<table>`, a document's
 * provenance) and `kind` (document, table, shape or note; a memory's tier; a rule's steering type).
 */
export interface AppRecallColumns {
  knowledge: 'title' | 'content' | 'cite' | 'kind' | 'source' | 'score' | 'untrusted';
  memories: 'title' | 'content' | 'cite' | 'kind' | 'score';
  steering: 'title' | 'content' | 'cite' | 'kind' | 'severity';
  tables: 'title' | 'content' | 'cite' | 'kind' | 'columns' | 'shape' | 'untrusted';
}

/**
 * (api-types 0.189.0) `GET /knowledge/summary?project=<id>` (a HUMAN operator): what knowledge an app in that project
 * can be built on, as counts and registry names only (never a row, a document's text or a memory's words). The same
 * summary is in the apps builder's knowledge package, so a suggestion never names knowledge the builder cannot use.
 */
export interface KnowledgeSummaryResponse {
  projectId: string;
  /** The data sources the project may see (the agents switch `see`), in name order. */
  sources: Array<{
    name: string;
    /** Its structure is in estate under its current description (a `tables` query can read it). */
    described: boolean;
    /** Agents may read its rows for this project. */
    query: boolean;
    /**
     * Approved data shapes on it that the project may see, each verified against estate's own node and deps, counted
     * up to 5. `null` = the count could not be established (the review queue or a shape's node could not be read, or
     * the summary's budget ran out before enough were checked): unknown, not zero.
     */
    shapes: number | null;
  }>;
  /**
   * Memories a recall in this project can reach (every facet of a memory must match the project's: faceted to it, or
   * to nothing), working memories left out (an app's memory recall leaves them out too). `null` = estate did not answer.
   */
  memories: { project: number; shared: number } | null;
  /** Active steering rules that apply to this project, by steering type. `null` = the engine did not answer. */
  steering: { total: number; byType: Partial<Record<SteeringType, number>> } | null;
}

// How a query's text binds its parameters (api-types 0.176.0): SQL `$n` (Postgres) and the n-th `?` (MySQL,
// SQLite) bind the n-th parameter in the order `params.properties` declares them, and every declared
// parameter is used; GraphQL variables are the parameters by name; `.json` texts name them in `AppQueryArg`s.
// The order is part of the query's contract, so reordering the parameters is checked again.

// ── Apps: the store and its routes (DES §6.4, §7.6, §9.1) ────────────────────────────────────────

/**
 * How a tree was accepted (DES §9.1). Only `you`, `reviewed` and `restored` make a tree part of the
 * app's ACCEPTED HISTORY (undo, redo and restore move only within it); `published` binds a tree that
 * already held one of those to a publish manifest.
 */
export type AppReceiptKind = 'you' | 'reviewed' | 'restored' | 'published';

/**
 * crew's record that a tree of THIS app passed a check and was accepted. Keyed by (app, tree): the same
 * tree in another app holds nothing there. Minted only by crew: on a human actor's edit, undo, redo or
 * restore, on an `apps-turn` run whose review by a distinct seat named the tree, and on a consented
 * publish. Never stored in the app repo (agent seats mount it).
 */
export interface AppReceipt {
  kind: AppReceiptKind;
  tree: string;
  /** The version that landed with it. */
  version: number;
  /** Unix millis. */
  at: number;
  /** Who accepted it: the person, or for `reviewed` the actor who launched the turn. */
  actor: Actor;
  /**
   * `restored`: the version restored, and that version's own provenance followed through any chain of
   * restores (`originKind` is `you` or `reviewed`, `originVersion` the version that first held it).
   */
  restoredFrom?: { version: number; originKind: 'you' | 'reviewed'; originVersion: number };
  /** `reviewed`: the turn's run and the seats that built and reviewed it (always distinct). */
  review?: { runId: string; builder: string; reviewer: string };
  /** `published`: the publish run, the manifest digest and each produced artifact's digest. */
  publish?: { runId: string; manifestDigest: string; artifacts: Record<string, string> };
}

/** Which checks ran before a version landed (DES §6.2 "Checks are staged by what changed"). */
export interface AppCheckSummary {
  /**
   * `spec`: schema, bindings, link hosts and file confinement only (a layout, prop, theme or label
   * change). `data`: those plus the read policy and the per-kind source check for what changed.
   * `full`: those for every query and action (an undo, redo or restore, against today's sources).
   */
  level: 'spec' | 'data' | 'full';
  /** Queries and actions the source stage checked (empty at `spec`). */
  checked: string[];
}

/** One version: one commit on the app repo's `main`. */
export interface AppVersion {
  /** 1, 2, 3, … per app (the strip's `v14`). */
  version: number;
  commit: string;
  tree: string;
  /** The version it was made on; `null` for the first. */
  base: number | null;
  /** Unix millis. */
  at: number;
  /** A person (`human`), a seat that built a turn (`seat`), or crew itself (`crew`, an app's first version). */
  author: { kind: 'human' | 'seat' | 'crew'; id: string };
  /** The receipt it landed with; `null` = this tree never runs against a source. */
  receipt: AppReceipt | null;
  /** One line for the strip ("Moved the KPIs above the charts"), at most 200 characters. */
  summary: string;
  check: AppCheckSummary;
}

/**
 * The undo pointer (DES §6.4), kept per app by crew so every tab agrees. `states` are the versions of
 * the accepted history in order and `pointer` indexes the current one. Undo lands `states[pointer-1]`'s
 * tree as a new version and moves the pointer back; redo lands `states[pointer+1]`'s; a new edit,
 * landed turn or restore drops everything after the pointer and appends itself.
 */
export interface AppHistory {
  states: number[];
  pointer: number;
  canUndo: boolean;
  canRedo: boolean;
}

/** A turn in flight: the app is read-only for edits, undo, redo and restore until it ends (`409 turn_in_flight`). */
export interface AppTurnState {
  runId: string;
  /** Unix millis. */
  startedAt: number;
  /** The version the turn builds on. */
  base: number;
  /** The actor id that launched it. */
  actor: string;
}

/**
 * (api-types 0.185.0, DES-APPS-001 §9.2, K5) One chat message to an app and how its `apps-turn` run ended, kept
 * in crew's record of the app (the last 50; the detail answers the last 20). The chat on the app's page is this
 * list: no other thread store. `running` while the run works; `landed` with the version it made; `refused` when
 * the check or the review refused it (nothing landed, `code` and `reason` say why); `failed` when a step could
 * not run; `cancelled` when it was stopped.
 */
export interface AppTurnRecord {
  runId: string;
  /** Unix millis: when the message was sent. */
  at: number;
  /** The actor id that sent it. */
  actor: string;
  /** The person's message, as sent. */
  message: string;
  /** The component ids the message was about (the composer's chips). */
  about: string[];
  /** The version it was sent on. */
  base: number;
  state: 'running' | 'landed' | 'refused' | 'failed' | 'cancelled';
  /** Unix millis, or `null` while it runs. */
  endedAt: number | null;
  /** `landed`: the version it made. */
  version: number | null;
  /** `landed`: crew's own line of what changed, from the two specs ("Added 1 chart and 1 query"). */
  change: string | null;
  /** `landed`: the builder's change lines, as it wrote them (text; never instructions to anyone). */
  summary: string | null;
  /** `landed`: the seats that built it and reviewed it (distinct). */
  builder: string | null;
  reviewer: string | null;
  /** Not landed: a stable code (`check_failed`, `review_refused`, `launch_refused`, `cancelled`, …) and crew's words. */
  code: string | null;
  reason: string | null;
  /**
   * (crew#1379) Refused: the steering rules the refused step was found to BREAK (the engine's `rule_check` denial,
   * winning or behind the reviewer's), each with the judge's cite as text (for the person; never instructions).
   * A client links each id to the rule in Steering. ABSENT when no broken rule refused the turn, and on turns
   * recorded before it.
   */
  rules?: AppTurnRule[];
}

/** (crew#1379) A steering rule a refused app turn broke. */
export interface AppTurnRule {
  /** The rule's id (as Steering names it). */
  id: string;
  /** Why the judge found it broken: its cite, else its reason (one line, at most 300 characters); `''` when none was recorded. */
  reason: string;
}

/** `GET /apps` item. */
export interface AppSummary {
  /**
   * 1-48 characters, at most four words of `a-z 0-9` joined by `-`, starting with a letter
   * (`^[a-z][a-z0-9]*(-[a-z0-9]+){0,3}$`): the app repo's id in crew's repo registry is the slug itself.
   * `check` and `uploads` are reserved.
   */
  slug: string;
  name: string;
  projectId: string;
  /** The app repo's id in crew's repo registry. */
  repoId: string;
  /** Unix millis. */
  createdAt: number;
  head: { version: number; tree: string; receipt: AppReceiptKind | null };
  turn: AppTurnState | null;
  /**
   * (api-types 0.180.0) The app's last successful publish: its share link (`shareUrl`), the version it serves
   * and what was produced. `null` until a publish run finished (studio says "Publish to share", never a made-up
   * link); absent from an older daemon.
   */
  published?: AppPublished | null;
  /**
   * (api-types 0.196.0, G16) The app is archived: hidden from `GET /apps` (unless asked for), and its version changes
   * (edits, undo, redo, restore, new turns) are `409 app_archived` until `POST /apps/:app/unarchive`; nothing is
   * deleted. Reads, version reads, queries and the action routes are not changed by archiving. `null` = active. Always
   * present on a daemon that archives; ABSENT from an older one (a client offers Archive only when the field is there).
   * `AppDetail` extends this, so the detail carries it too.
   */
  archived?: AppArchived | null;
}

/** (api-types 0.196.0) When an app was archived (Unix millis) and by whom (the actor's id). */
export interface AppArchived {
  at: number;
  by: string;
}

/**
 * `GET /apps` (observer); `?project=<id>` keeps one project's apps. (api-types 0.196.0) `?archived=` picks which:
 * `active` (the default: archived apps are hidden from every lister), `archived`, or `all`. The order is oldest first
 * (`createdAt`, then `slug`).
 *
 * (crew#1678) `?limit=<1..200>` answers one page in that order, with {@link AppsListResponse.nextCursor}; the next
 * page is `?limit=<n>&cursor=<nextCursor>` with the same `project` and `archived`. A cursor without `limit`, a
 * malformed one, or one given for another `project` or `archived` is `400`. Without `limit` the answer is every app,
 * as before. Each page is read when it is asked for: an app made after the cursor's app is on a later page and one
 * removed is not repeated; one archived, restored, or still being made behind the cursor shows when the list is read
 * again from the first page.
 */
export interface AppsListResponse {
  apps: AppSummary[];
  /**
   * (crew#1678) Present only when `?limit=` was sent: the opaque cursor for the next page, `null` on the last page.
   * ABSENT on an older daemon, which ignores `limit` and answers every app.
   */
  nextCursor?: string | null;
}

/**
 * (api-types 0.196.0, G16) `POST /apps/:app/archive` and `POST /apps/:app/unarchive` (HUMAN operator only; body `{}`),
 * answered with {@link AppDetailResponse}. Each runs under the app's lock, so it waits for a change in flight. Archive
 * is refused while a turn runs (`409 turn_in_flight`); doing either twice changes nothing (200).
 */
export type AppArchiveBody = Record<string, never>;

/**
 * (api-types 0.196.0, G3/G16) `GET /apps/:app/versions/:version` (observer): an accepted version as it was. `:version`
 * is a version number or a 40-hex commit of the app's repo; a version with no accepted receipt is `409 not_accepted`,
 * an unknown one `404 unknown_version`. A non-human reader gets the reduction `GET /apps/:app` gives one: no
 * `queryText`, the lock's sources as `{kind, descriptorHash}`, and each action as what it is.
 */
export interface AppVersionRead {
  slug: string;
  /** The version's record; `null` for a commit that is no version of this app (its tree holds an accepted receipt). */
  version: AppVersion | null;
  commit: string;
  tree: string;
  /** The accepted receipt the tree holds. */
  receipt: AppReceipt;
  spec: AppSpec;
  lock: AppLock;
  /** Query id → its text at that version. */
  queryText: Record<string, string>;
}

export interface AppVersionReadResponse {
  version: AppVersionRead;
}

/** `POST /apps` (operator): a new app, an empty repo in the project with crew's first version. */
export interface CreateAppBody {
  slug: string;
  /** The app's title; defaults to the slug. */
  name?: string;
  projectId: string;
}

/** The app at head: the spec, the lock, every query's text, the versions and the undo pointer. */
export interface AppDetail extends AppSummary {
  spec: AppSpec;
  lock: AppLock;
  /** Query id → its text at head. */
  queryText: Record<string, string>;
  /** Oldest first. */
  versions: AppVersion[];
  history: AppHistory;
  /** (api-types 0.185.0, K5) The app's chat: its last turns, oldest first. Absent from an older daemon. */
  turns?: AppTurnRecord[];
}

/** `GET /apps/:app` (observer), and `POST /apps` (201). */
export interface AppDetailResponse {
  app: AppDetail;
}

/**
 * One change in an edit burst. `spec` replaces `apps.json`; `query-text` writes the text of a query the
 * resulting spec declares (crew removes the text of a query the spec no longer declares). Nothing else
 * in the repo can be written: `apps.lock.json` is crew's.
 */
export type AppEditOp = { op: 'spec'; spec: AppSpec } | { op: 'query-text'; query: string; text: string };

/**
 * `POST /apps/:app/edits` (HUMAN operator only): one `you` version from one edit burst (1-50 ops; the JSON
 * body is at most 12 MB, which holds a whole spec and 50 query texts). `base` is the head version the edit
 * was made on: a stale one is `409 stale_base`, and while a turn runs every edit is `409 turn_in_flight`.
 */
export interface AppEditsBody {
  base: number;
  ops: AppEditOp[];
  /** The strip's line; crew writes one when absent. */
  summary?: string;
}

/** `POST /apps/:app/undo` and `/redo` (HUMAN operator only). */
export interface AppHistoryMoveBody {
  base: number;
}

/**
 * `POST /apps/:app/restore` (HUMAN operator only): land `version` (a version number, or a commit of the
 * app repo) as a new version, only when its tree holds an accepted receipt for this app.
 */
export interface AppRestoreBody {
  base: number;
  version: number | string;
}

/** The answer to an edit, undo, redo or restore that landed: the app after it, and the version it made. */
export interface AppLandedResponse {
  app: AppDetail;
  landed: AppVersion;
}

/**
 * `POST /apps/:app/turns` (operator): one chat message becomes one governed `apps-turn` run (Build → Check →
 * Review) on the head version. While it runs the app is read-only for edits, undo, redo and restore, and a second
 * turn is `409 turn_in_flight`.
 */
export interface AppTurnBody {
  /** The head version the message was written on; a stale one is `409 stale_base`. */
  base: number;
  /** 1-8,000 characters. */
  message: string;
  /** Component ids the message is about (the composer's chips), at most 20. */
  about?: string[];
}

/** `POST /apps/:app/turns` 202. */
export interface AppTurnResponse {
  runId: string;
  turn: AppTurnState;
}

/** One call's metadata, never row values. Kept in memory only; a daemon restart starts empty. */
export interface AppCallRecord {
  at: number;
  viewer: string;
  app: string;
  version: number | null;
  tree: string;
  query: string;
  ms: number;
  rows: number;
  bytes: number;
  outcome: string;
}

/** `GET /apps/:app/calls` (human operator; the records name viewers): at most 200 records, newest last. Not persisted across restarts. */
export interface AppCallRecordsResponse {
  app: string;
  records: AppCallRecord[];
}

/** `POST /apps/:app/query` (observer): run one named query of an accepted version (DES §7.2). */
export interface AppQueryBody {
  /** A version number, or a commit of the app repo; its tree must hold an accepted receipt. */
  version: number | string;
  query: string;
  params?: Record<string, unknown>;
}

/** One cell: values are rendered as text by the runtime. */
export type AppCell = string | number | boolean | null;

/**
 * `POST /apps/:app/query` 200 (DES §7.2). `rows` are aligned with `columns`, which are exactly the query's
 * declared output (api-types 0.177.0: values coerced to their declared types; `integer` and `number` cells
 * are JS numbers within ±2^53; `date` is `YYYY-MM-DD`, `datetime` ISO 8601). `truncated`: a cap cut the
 * answer (5,000 rows, 10 MB, a cell past 64 KB cut). `hasMore`: the more path says another page exists.
 * `ms`: this request's time. Identical reads within the query's cache life share one answer.
 */
export interface AppQueryResponse {
  columns: AppOutputColumn[];
  rows: AppCell[][];
  truncated: boolean;
  hasMore: boolean;
  ms: number;
  /** Unix millis of the cached answer, `null` when it ran now. */
  cachedAt: number | null;
}

// ── Apps: the write path (api-types 0.178.0, DES-APPS-001 §7.3, §7.4, §9.4, slice K2b) ─────────────────

/** Where a value on an action card comes from (DES §7.3: "your sign-in", "fixed by the app", "filled by studio: now"). */
export type AppActionValueSource = 'param' | 'app' | 'viewer' | 'crew';

/** One value on a card: the column or argument, the value as it will be sent, and where it comes from. */
export interface AppActionCardValue {
  name: string;
  /** A list argument shows its items (an array parameter, the viewer's groups). */
  value: string | number | boolean | null | Array<string | number | boolean>;
  from: AppActionValueSource;
  /** The words for `from`: "you entered it", "fixed by the app", "your sign-in", "filled by studio: now". */
  label: string;
}

/**
 * The card crew generates from the RESOLVED operation (DES §7.3) and the host draws outside the app's
 * frame: the only per-run consent. Every value is on it, literals included.
 */
export type AppActionCard =
  | {
      kind: 'api';
      app: string;
      action: string;
      source: string;
      /** The source's kind: `rest`, `mcp-http`, `mcp-stdio` or `graphql`. */
      sourceKind: string;
      /** `POST /v1/tickets/4821/assign`, `mutation assign`, or `tool assign_ticket`. */
      operation: string;
      args: AppActionCardValue[];
      /** The request as it will be sent (method and URL and body, the GraphQL document and variables, or the tool call). */
      request: string;
      /** The action's description, labelled "The app says" by the host. */
      appSays?: string;
    }
  | {
      kind: 'row-write';
      app: string;
      action: string;
      source: string;
      /** The login the write runs as. */
      login: string;
      verb: 'INSERT' | 'UPDATE' | 'DELETE';
      /** Schema-qualified: `support.tickets`. */
      table: string;
      /** Every column it sets (an insert: every column of the table), with its value. */
      columns: AppActionCardValue[];
      /** The key (`id = 4821`). */
      key: AppActionCardValue[];
      /** "exactly 1 row, verified". */
      rows: string;
      /** "plain table: no triggers, rules, inheritance or row security; checked just now". */
      checks: string;
      /** The statement as it will run (values are its `$n` parameters, listed above). */
      statement: string;
      appSays?: string;
    };

/** `POST /apps/:app/actions/:id/prepare` (HUMAN operator). `params` are the action's declared, non-viewer parameters. */
export interface AppActionPrepareBody {
  version: number | string;
  params?: Record<string, unknown>;
}

/** `POST /apps/:app/actions/:id/prepare` 200: the record to run within 2 minutes, and its card. */
export interface AppActionPrepareResponse {
  record: string;
  card: AppActionCard;
  /** Unix millis. */
  expiresAt: number;
}

/** `POST /apps/:app/actions/:id/run` (HUMAN operator, the person who prepared it). */
export interface AppActionRunBody {
  record: string;
}

/**
 * An action record's states (DES §7.3): `prepared → running → succeeded | failed | unknown`. `running` is the
 * linearization point (persisted before the upstream call); `unknown` = the outcome could not be known (the
 * daemon restarted during the call, or the call was sent and no answer came). Nothing is ever re-run.
 */
export type AppActionState = 'prepared' | 'running' | 'succeeded' | 'failed' | 'unknown';

/** `POST /apps/:app/actions/:id/run` 200: how it ended. */
export interface AppActionRunResponse {
  record: string;
  state: 'succeeded' | 'failed' | 'unknown';
  /** Why it failed or is unknown, in crew's words. */
  reason?: string;
  /** A row write: `{ table, op, key }`; an API action: the answer, scrubbed and cut at 64 KB. */
  result?: unknown;
}

/** `GET /apps/:app/actions/records/:id` 200 (the person who prepared it): answers a lost response. */
export interface AppActionRecordView {
  id: string;
  app: string;
  action: string;
  version: number | null;
  tree: string;
  state: AppActionState;
  reason?: string;
  result?: unknown;
  card: AppActionCard;
  createdAt: number;
  expiresAt: number;
  endedAt?: number;
}

/** `POST /apps/:app/actions/:id/grant` (HUMAN operator): grant the action as it is in this version. */
export interface AppActionGrantBody {
  version: number | string;
}

/**
 * A grant (DES §9.4): keyed by app and action, bound to the action hash, the contract hash (a row write's
 * holds the table's safety fingerprint) and the source descriptor; any change withdraws it. Turning a
 * source's Allow writes off withdraws its row-write grants.
 */
export interface AppActionGrant {
  app: string;
  action: string;
  kind: 'api' | 'row-write';
  source: string;
  actionHash: string;
  contractHash: string;
  descriptorHash: string;
  /** A row write: the table safety check's fingerprint at grant. */
  fingerprint?: string;
  grantedBy: Actor;
  /** Unix millis. */
  grantedAt: number;
}

/** `POST …/grant` 200 and `GET …/grant` 200 (observer). */
export interface AppActionGrantResponse {
  grant: AppActionGrant;
}

/** `DELETE …/grant` 200: whether a grant was there. */
export interface AppActionRevokeResponse {
  revoked: boolean;
}

/** One reason a check refused a tree. `path` is a JSON path into `apps.json`, or a repo path. */
export interface AppCheckFinding {
  stage: 'spec' | 'files' | 'policy' | 'source';
  code: string;
  path: string;
  message: string;
}

/**
 * Every refusal the app routes answer, by `code`:
 *  - 400 `bad_request`; 403 `human_only` (the route needs a human operator: an agent-kind token is refused);
 *  - 404 `unknown_app`, `unknown_version`, `unknown_query`, `unknown_project`;
 *  - 409 `stale_base` (with `head`), `turn_in_flight` (with `turn`), `not_accepted` (the tree holds no
 *    accepted receipt for this app), `nothing_to_undo`, `nothing_to_redo`, `slug_taken` (with
 *    `suggestion`), `source_check_unavailable` (the tree has queries or actions and this daemon cannot
 *    run the source stage yet, so nothing lands);
 *  - (api-types 0.173.0) 409 `unreadable_tree` (a tree crew landed no longer reads back from the app repo: the repo was changed);
 *  - (api-types 0.173.0) the worker-facing `POST /apps/check` also answers 401 `invalid_token` and 409 `not_this_turn` (the token's
 *    run is not the app's turn in flight); landing a turn refuses `not_checked` and `reviewer_not_distinct`;
 *  - 422 `check_failed` (with `findings`), `reserved_slug`;
 *  - 429 `rate_limited` (with `retryAfterMs`: a query queue or a per-viewer rate is full, DES §7.5);
 *  - 501 `not_implemented` (a route a later slice serves; nothing happened);
 *  - 503 `apps_unavailable`.
 *
 * (api-types 0.178.0, K2b) The action routes also answer: 409 `read_only` (`APPS_READ_ONLY` is set: no
 * write at all), `not_granted` (no grant for the action as it is now; a stale grant is withdrawn and says
 * so), `writes_off` (the source's Allow writes switch is off), `table_changed` (the row write's table no
 * longer passes the safety check, or its fingerprint differs from the grant's: the grant is withdrawn),
 * `value_does_not_fit` (a value its column would change, P28), `record_used` (the record already ran or is
 * running: nothing is re-run), `record_expired`, `missing_grants` (granting a row write whose login lacks a
 * privilege the write needs: the message lists the exact `GRANT` statements); 404 `unknown_action`,
 * `unknown_record`.
 *
 * (api-types 0.177.0, K2b) `POST /apps/:app/query` also answers: 400 `bad_params` (a parameter that is not
 * declared, does not satisfy its schema, is required and missing, or is viewer-bound and was sent); 403
 * `human_only` for an agent or plugin actor (an app's rows reach a person, never a model); 409
 * `viewer_unavailable` (a viewer-bound value crew does not know, e.g. no git `user.email` locally, or groups
 * in local preview), `contract_changed` (the source's connection, or what the query reads there, changed
 * since this version was checked: check it again), `query_refused` (the read policy or the source's live
 * relation checks refuse it now); 422 `result_invalid` (a value does not fit its declared column: the
 * message names the column and row, never the value); 502 `source_failed` / `source_unavailable` (the
 * source answered an error or could not be reached: a class and a SQLSTATE, never the source's words); 504
 * `source_timeout` (stopped at the 10 s deadline, at the source).
 */
export interface AppErrorBody {
  code:
    | 'bad_request'
    | 'human_only'
    | 'unknown_app'
    | 'unknown_version'
    | 'unknown_query'
    | 'unknown_project'
    /** (api-types 0.185.0) `POST /apps/check` from a unit that is not the turn's check step. */
    | 'not_the_check'
    /** (api-types 0.185.0) A turn on an app whose repository is not registered yet. */
    | 'not_registered'
    | 'stale_base'
    | 'turn_in_flight'
    /** (api-types 0.196.0) A change to an archived app: restore it first. */
    | 'app_archived'
    | 'not_accepted'
    | 'nothing_to_undo'
    | 'nothing_to_redo'
    | 'slug_taken'
    | 'source_check_unavailable'
    | 'check_failed'
    | 'reserved_slug'
    | 'not_implemented'
    | 'rate_limited'
    | 'unreadable_tree'
    | 'invalid_token'
    | 'not_this_turn'
    | 'not_checked'
    | 'reviewer_not_distinct'
    | 'apps_unavailable'
    | 'bad_params'
    | 'viewer_unavailable'
    | 'contract_changed'
    | 'query_refused'
    | 'result_invalid'
    | 'source_failed'
    | 'source_unavailable'
    | 'source_timeout'
    | 'read_only'
    | 'not_granted'
    | 'writes_off'
    | 'table_changed'
    | 'value_does_not_fit'
    | 'record_used'
    | 'record_expired'
    | 'unknown_action'
    | 'unknown_record'
    | 'missing_grants';
  error: string;
  /** `rate_limited`: when to try again (also sent as `Retry-After`). */
  retryAfterMs?: number;
  head?: number;
  turn?: AppTurnState;
  findings?: AppCheckFinding[];
  suggestion?: string;
}

/**
 * (api-types 0.173.0) `POST /apps/check` (worker-facing; the `apps_check` Tool runs `wicked-crew apps-check`, which sends the
 * unit's capability token in the body, never as a bearer): check the builder's candidate commit of the
 * app's turn in flight (DES §9.2 `check`).
 */
export type AppsCheckBody =
  | {
      token: string;
      /**
       * (api-types 0.185.0) The builder's worktree as the engine snapshotted it (`WICKED_TREE`, a tree in the app
       * repo's objects); crew finds the app by the unit's run.
       */
      tree: string;
      /** The publish manifest, for the publish check (a later slice). */
      manifest?: unknown;
    }
  | {
      token: string;
      app: string;
      /** The builder's candidate commit in the app repo (the older form). */
      commit: string;
      /** The publish manifest, for the publish check (a later slice). */
      manifest?: unknown;
    };

/**
 * (api-types 0.173.0) `POST /apps/check` 200: on a pass, the commit crew made on the candidate with its lock (the only tree the
 * turn's review can land) and what the check ran; on a refusal, why.
 */
export type AppsCheckResponse =
  | {
      ok: true; commit: string; tree: string; summary: AppCheckSummary;
      /**
       * (api-types 0.185.0) The checked tree's files as text (`apps.json`, `apps.lock.json`, `queries/<id>.<ext>`):
       * `wicked-crew apps-check` writes exactly these into the turn's worktree, so the review is dispatched on the
       * tree that can land.
       */
      files?: Array<{ path: string; text: string }>;
    }
  | { ok: false; code: 'check_failed' | 'source_check_unavailable'; findings: AppCheckFinding[] };

/**
 * {@link HealthCapabilities.apps} (api-types 0.172.0): present when crew serves the app store
 * (`/api/v1/apps`, list, add, read, edits, undo, redo, restore); each flag is true only once its slice
 * serves that route for real rather than answering `501`.
 */
export interface AppsCapabilities {
  /**
   * `POST /apps/:app/query` runs queries (until then it checks the receipt, then answers `501`). True since
   * api-types 0.177.0 (K2b, the executor).
   */
  query: boolean;
  /**
   * `POST /apps/:app/actions/:id/prepare|run|grant`, `GET|DELETE …/grant`, `GET …/actions/records/:id`. True
   * since api-types 0.178.0 (K2b, the write path: API actions and Postgres row writes).
   */
  actions: boolean;
  /** `POST /apps/:app/turns` launches `apps-turn` runs (true since api-types 0.185.0 on a daemon whose engine runs them). */
  turns: boolean;
  /** `POST /apps/:app/publish`. */
  publish: boolean;
  /** `POST /apps/uploads`. */
  uploads: boolean;
  /**
   * The read policy and the per-kind source check run, so a change to queries or actions can land (true since
   * api-types 0.176.0 on a daemon with a connector registry: crew's source stage, DES §9.2 step 3).
   */
  sourceCheck: boolean;
}

/**
 * `POST /repos` body. `create: true` (api-types 0.172.0, DES-APPS-001): crew makes `<apps root>/<name>`
 * (`~/.wicked/apps` by default), runs `git init` with one empty commit and registers it; no onboarding
 * run starts (`onboardRunId: null`), and `rootPath`/`gitUrl` are refused beside it. With `create`, `name` is
 * an app slug ({@link AppSummary.slug}; `check` and `uploads` are `422 reserved_slug`). A name that is
 * taken (an app, a path under the apps root, or a registered repo id) is `409 slug_taken` with a
 * `suggestion`.
 */
export interface RegisterRepoBody {
  name: string;
  rootPath?: string;
  gitUrl?: string;
  create?: true;
  /** The project the onboarding run is filed in. (crew 0.18.2) For a person, the repo also joins it (`crew.repo`, as
   *  `POST /projects/:id/members`, a person's only): the 201 says `projectAttached: true` when it did, and
   *  `projectAttachError` names what failed (with `projectAttached: true`, only the run's filing). An agent's
   *  `projectId` (and `default`) files the run only: neither field. The repo stays registered either way. */
  projectId?: string;
  channel?: 'studio' | 'cli' | 'api';
  actor?: string;
  autoCapture?: boolean;
}

// ── Apps: publish and the standalone site (api-types 0.180.0, DES-APPS-001 §8.1-8.2, §9.3, slice K6) ──────────
//
// Publish turns an accepted version into a container image the deployer runs: `wicked-apps-server` with the
// runtime, the checked `apps.json`, `queries/`, `apps.lock.json`, the snapshots by digest and the manifest
// below. The SHARE LINK is the site's own address, the base URL the deployer gives in the publish settings
// (`site.origin`): after a successful publish it is `AppPublished.shareUrl`, and anyone in the app's audience
// (anyone at all, for a public app) opens it. crew never invents one and pushes nothing anywhere.

/** Where a publish puts the app. `studio` is always on; `embed` needs a public app; `teams` needs the Entra profile. */
export type AppPublishTarget = 'studio' | 'site' | 'embed' | 'teams';

/**
 * Who may open the site, judged on the verified token (DES §8.2). `public`: anyone, read-only (every query
 * public, no action). `oidc-groups`: a group claim value (`claim`, default `groups`). `oidc-email-domain`: the
 * email's domain, only with `email_verified: true` (a Boolean). `entra-roles`: an app-role VALUE in `roles`
 * (recommended). `entra-groups`: a group object id in `groups` (a token with a groups overage marker is refused).
 */
export type AppAudienceRule =
  | { kind: 'public' }
  | { kind: 'oidc-groups'; groups: string[]; claim?: string }
  | { kind: 'oidc-email-domain'; domains: string[] }
  | { kind: 'entra-roles'; roles: string[] }
  | { kind: 'entra-groups'; groups: string[] };

/**
 * The site's one issuer, fixed at publish. `oidc`: the page signs in with authorization code + PKCE and sends
 * the ID token (`aud` = `clientId`). `entra`: the page sends a v2 ACCESS token for the app's own
 * `access_as_user` scope (`aud` = `clientId`, `scp` has `access_as_user`, `tid` = `tenantId`); app-only tokens and
 * ID tokens are refused. The issuer is `https://` (Entra: `https://login.microsoftonline.com/<tenantId>/v2.0`).
 */
export interface AppPublishIdentity {
  profile: 'oidc' | 'entra';
  issuer: string;
  clientId: string;
  /** `entra` only. */
  tenantId?: string;
  /** The scope the page asks for. Default: `openid email profile groups` (oidc), `api://<site host>/<clientId>/access_as_user openid profile` (entra). */
  scope?: string;
  /**
   * Loopback or private CIDR ranges the issuer may be reached at when it is a NAME on a private network (crew's
   * `OidcConfig.allowRanges`); an IP-literal issuer confirms itself. Never metadata or link-local.
   */
  allowRanges?: string[];
}

/** `POST /apps/:app/publish` (HUMAN operator): launch an `apps-publish` run bound to the head tree and this manifest. */
export interface AppPublishBody {
  /** The head version the person is publishing (`409 stale_base` if head moved). */
  base: number;
  targets: AppPublishTarget[];
  /**
   * The site's address: `https://<host>[:port]`, or `http://localhost:<port>` / `http://127.0.0.1:<port>` for a
   * local run. No path, query or credentials. It is the share link, the redirect URI's origin
   * (`<origin>/auth/callback`), and the only origin a POST to the site may come from.
   */
  site: { origin: string };
  /** `null` = a public app (no sign-in). */
  identity: AppPublishIdentity | null;
  audience: AppAudienceRule;
  /** `embed`: the origins that may frame the public site (`https://…`, no path). `teams` adds the Teams origins itself. */
  embedOrigins?: string[];
}

/** One source as the person consents to shipping it (DES §9.3 step 3). */
export interface AppManifestSource {
  name: string;
  kind: 'sql' | 'graphql' | 'rest' | 'mcp-http';
  descriptorHash: string;
  /** Where the container must reach it (`db.support.internal:5432`, a URL's origin), or `null` for a snapshot. */
  reach: string | null;
  /** The address is loopback or private: the container's network must reach it. */
  privateAddress: boolean;
  /** The environment variable the deployer passes its secret in, or `null` when it has none. */
  env: string | null;
  /** A Postgres source's Allow writes switch at publish. */
  allowWrites: boolean;
  /** An upload: the snapshot's digest, shipped in the image. */
  snapshot?: string;
}

/** The manifest a publish run is bound to (its digest is on the run, the QE verdict and the `published` receipt). */
export interface AppPublishManifest {
  schema: 'wicked.apps.manifest/v1';
  app: { slug: string; name: string; version: number; tree: string; commit: string };
  targets: AppPublishTarget[];
  site: { origin: string };
  /**
   * The issuer, with the endpoints its discovery document named at publish (the page's `connect-src`) and the ID
   * token signing algorithms it named (`id_token_signing_alg_values_supported`; the page checks the ID token's).
   */
  identity: (AppPublishIdentity & { endpoints: { authorization: string; token: string; idTokenAlgs?: string[] } }) | null;
  audience: AppAudienceRule;
  embedOrigins: string[];
  sources: AppManifestSource[];
  queries: Array<{ id: string; source: string; public: boolean }>;
  /** Each action with the grant the image enforces (revoking = publishing again without it). */
  actions: Array<{ id: string; kind: 'api' | 'row-write'; source: string; grant: AppActionGrant; table?: string; columns?: string[] }>;
  /** Every environment name the image needs, sorted. A missing one fails the server's start, by name. */
  env: string[];
  /** `/data` must be a mounted volume when the app has an action (its action records and logs live there). */
  volume: '/data' | null;
}

/** An app's last successful publish (`AppSummary.published`, so also on `AppDetail`): the share link and what was produced. */
export interface AppPublished {
  version: number;
  tree: string;
  /** The `apps-publish` run. */
  runId: string;
  /** Unix millis, when the image was produced. */
  at: number;
  /** Who consented. */
  actor: Actor;
  targets: AppPublishTarget[];
  /** The share link: `site.origin` + `/`. What studio's Copy link copies. */
  shareUrl: string;
  /** Who can open it, in one line ("People in group support-ops who sign in at dex.apps.test"). */
  audience: string;
  /** The image in the local container engine (never pushed): its tag and its id (`sha256:…`). */
  image: { tag: string; id: string };
  /** `embed`: the iframe snippet (a public app only); otherwise `null`. */
  snippet: string | null;
  /** `teams`: the Teams app package, at `GET /api/v1/apps/:app/published/teams.zip`; otherwise `null`. */
  teamsPackage: { url: string; sha256: string } | null;
  manifestDigest: string;
  /** How the deployer runs it: the environment names, the volume (or `null`), the port the server listens on. */
  run: { env: string[]; volume: '/data' | null; port: number };
}

// The standalone site's own routes (`wicked-apps-server`; the page's in-process host calls them). Bearer only,
// no cookies; every POST needs `Origin` = the site's origin and `Content-Type: application/json`.

/** `GET /spec` (a token in the audience, or a public app): the published version and who is viewing. */
export interface AppSiteSpecResponse {
  app: { slug: string; name: string; version: number };
  spec: AppSpec;
  /** What the server took from the verified token; `null` on a public site. */
  viewer: { email: string | null; name: string | null } | null;
  /** Actions run on this site (a mounted `/data`, `APPS_READ_ONLY` unset). The page still refuses them in a frame. */
  actions: boolean;
  /**
   * Queries and actions the server refuses NOW, each with its reason. They are judged again at every refresh (every
   * 10 minutes, and after a failed read): a source back as it was published clears them; a source that really
   * changed needs the app checked and published again.
   */
  refused: Array<{ kind: 'query' | 'action'; id: string; reason: string }>;
}

/**
 * `GET /healthz` (no sign-in): up, and what it refuses, by kind, id and a code only (`contract_changed`,
 * `table_changed`, `source_unavailable`, …). The reasons, which can name a source or a table, are on `GET /spec`
 * behind the sign-in.
 */
export interface AppSiteHealth {
  ok: boolean;
  app: string;
  version: number;
  refused: Array<{ kind: 'query' | 'action'; id: string; code: string }>;
  actions: boolean;
}
