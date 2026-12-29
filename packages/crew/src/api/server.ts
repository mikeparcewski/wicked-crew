import { BridgeCredentials, bridgeRewriteUrl, sweepStaleKeys } from '../interactive/bridge-credential.js';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebSocket } from 'ws';
import { DecisionLedger } from '../decisions/ledger.js';
import type { ChatDecisionRecorder } from '../decisions/chat-recorder.js';
import type { ConsiderationService } from '../decisions/consider.js';
import { requestOrigin, shellCsp } from '../editors/csp.js';
import { conformanceRuntimeRoot, exportEngineConformanceEnv, exportManagedChrome, managedChromium } from '../editors/conformance-runtime.js';
import { launchRosterNaming, registerRoutes } from './routes.js';
import { sweepStagedDocuments } from './run-documents.js';
import { APPS_ACTIONS_STATE_FILENAME, AppActionStore } from '../apps/actions/store.js';
import { APPS_STAGES_STATE_FILENAME, AppStageStore } from '../apps/actions/stages.js';
import { CONVERSATION_LINEAGE_FILENAME, ConversationLineage } from '../apps/actions/lineage.js';
import { CONVERSATION_APPS_FILENAME, ConversationApps } from '../apps/actions/conversation-apps.js';
import { AppsRedescriber } from '../apps/exec/redescribe.js';
import { AppsSourceStage } from '../apps/exec/source-stage.js';
import { APPS_STATE_FILENAME, AppStore, defaultAppsRoot } from '../apps/store.js';
import { agentMay } from '../knowledge/gate/access.js';
import { AppsSelfCheck } from '../apps/self-check.js';
import { AppTurnService, PackageKnowledge, appsUnitResolver, reviewRequirementFromEnv } from '../apps/turns.js';
import { freshenCheckout } from './chat-freshness.js';
import { ErrorRing, teeStreamWithErrorRing } from './diagnostics.js';
import { GateCache } from './gate-cache.js';
import { ElicitationCache } from './elicitation-cache.js';
import { AskServer } from '../mcp/ask-server.js';
import { bearerHashOf, LOCAL_ACTOR, registerAuthHooks, resolveAuth, selectWsProtocol, type AuthOptions } from './auth.js';
import type { BoundSocket } from './auth-tokens.js';
import { InstallConsent, installUnitResolver } from './install-consent.js';
import { corsAllowed, refuseRequest } from './origin-guard.js';
import { guardUpgrades, registerFrameGuard } from './frame-guard.js';
import { registerServerErrorBody } from './server-error-body.js';
import { assertScratchBoot, registerScratchMode, scratchIdentityFromEnv, sweepScratch } from './scratch-daemon.js';
import { registerUiTextScrub } from './ui-text.js';
import { API_PREFIX } from './api-prefix.js';
import { AuditLog } from './audit.js';
import { defaultEvalStoreRoot, EvalRunStore } from './eval-store.js';
import { DefaultEvalStore } from '../evals/store.js';
import { RetryIndex } from './retry-index.js';
import { GroupIndex } from './group-index.js';
import { RunTimingIndex, recordRunLaunched } from './run-timing-index.js';
import { frameHiddenFrom, isPrivateChatRun, plainChatRunHidden, type ChatRunPrivacyDeps } from './chat-run-privacy.js';
import { recordBaseUnfetched } from './run-base-notice.js';
import { OnboardingCaptureChain } from './onboarding-capture.js';
import { INSPECT_WORKFLOW, InspectService, defaultInspectionsDir, loadInspectWorkflow } from '../inspect/service.js';
import { DETECT_WORKFLOW, loadDetectWorkflow } from '../workflow-catalog/detect-service.js';
import { registerInspectRoutes } from '../inspect/routes.js';
import { DISTILL_WORKFLOW, RunLearningsService, defaultLearningsDir, loadDistillWorkflow, runLearningsMode } from '../learnings/service.js';
import { memoryContents, proposalRows, submitLearning } from '../learnings/estate.js';
import { recallChatLearnings, recallLearnings } from '../learnings/recall.js';
import { registerLearnRoutes } from '../learn/routes.js';
import { registerPersonaRoutes } from '../persona/routes.js';
import { PersonaStore } from '../persona/store.js';
import { registerSetupRoutes } from '../setup/routes.js';
import { voiceBlock } from '../persona/voice.js';
import { VoiceInjectInputs } from '../voice/inject-input.js';
import { factsUnitResolver, registerInsightsRoutes } from '../insights/routes.js';
import { registerStudioUsage, StudioUsage, studioUsageCatalog } from '../insights/studio-usage.js';
import { RepoOrigins } from './repo-origins.js';
import { migrateInertPolicyRules } from './policy-landing.js';
import { ReviewService } from '../insights/review-service.js';
import { InsightsStore } from '../insights/store.js';
import { ANALYZE_CLI, REVIEW_WORKFLOW, defaultReviewsDir, loadReviewWorkflow } from '../insights/workflow.js';
import { RUN_EVALS_CLI, RUN_EVALS_WORKFLOW, defaultEvalRunsDir, loadRunEvalsWorkflow } from '../evals/workflow.js';
import { registerScheduleRoutes } from '../schedules/routes.js';
import { WorkflowScheduler, cancelOnItsRecord, type ScheduledLaunch } from '../schedules/scheduler.js';
import { DEFAULT_REVIEW_SCHEDULE_ID, ScheduleStore } from '../schedules/store.js';
import { LearnScheduler } from '../learn/scheduler.js';
import { LearnScheduleStore } from '../learn/schedule-store.js';
import { GuidanceIndex } from './guidance-index.js';
import { ChatScopeIndex, reapStaleChatNamespaces } from './chat-scope.js';
import {
  chatCitationDeps,
  citationsFrame,
  verifyCitations,
  type ChatCitationDeps,
  type VerifyOptions,
} from './chat-citations.js';
import {
  DeliveryIndex,
  DeliveryResolver,
  gitRunBranchIsEmpty,
  gitWorktreeIsClean,
  canDeliverResolver,
  deliverUnitOf,
  deliveredCommitFor,
  recordDelivery,
  type VacuityProbes,
} from './delivery-index.js';
import { CodebaseArchiveStore, archiveKey, deliverDispatchKey } from './codebase-archive.js';
import { DeliveryFreeze } from './delivery-freeze.js';
import { DeliveryDerivationCache } from './delivery-cache.js';
import { registerClient, broadcast } from '../events/bus.js';
import { decisionVisibleTo } from '../decisions/visibility.js';
import type { DecisionRecord } from '../decisions/types.js';
import { announcingEstate, announcingProjectBus, decisionFrameHidden, sharedChangeOfAudit } from './shared-changes.js';
import { TerminalHub, registerTerminalWs } from '../events/terminals.js';
import { startInteractiveDraftSubscriber, isAnotherProjectsDraftKey } from '../interactive/draft-events.js';
import { startInteractiveEditSubscriber } from '../interactive/edit-events.js';
import { putLearnedThemeViaBridge, startInteractiveThemeSubscriber } from '../interactive/theme-events.js';
import { DiscoveredModelCatalog } from '../interactive/model-catalog.js';
import { AuthorModelStore } from '../interactive/review-models.js';
import { authoringRunsFromLedgers, isAnotherProjectsReviewKey, readDocVersionViaBridge, startInteractiveReviewSubscriber } from '../interactive/review-events.js';
import { REVIEWS_DIRNAME, removeDocReviews } from '../interactive/review-ledger.js';
import { InteractiveBridgePool, boundOrigin, type BridgePoolIo } from '../interactive/bridge-pool.js';
import { startInteractiveChatSubscriber } from '../interactive/chat-events.js';
import { RunSkillGapIndex } from '../skills/phase-skill-gaps.js';
import { defaultInteractiveRoot, resolveProjectInteractiveRoot } from '../interactive/bridge-root.js';
import { sweepDocLedgers, type DocLedgerSource, type DocLedgerSweep } from '../interactive/doc-ledger-sweep.js';
import { DocRunIndex } from '../interactive/doc-run-index.js';
import { TestSetIndex, registerTestSetForRun } from '../qe/test-sets.js';
import { DocGroundingStore } from '../interactive/doc-grounding.js';
import { ProjectSettingsStore } from '../projects/settings.js';
import { crewStateHome, isDefaultStateHome } from '../projects/state-home.js';
import { RunSourcePicks } from './run-sources.js';
import { coreUnitId } from './evidence.js';
import { discoverMcpServers } from '../mcp/discovery.js';
import { probeMcpServer } from '../mcp/probe.js';
import { budgetFromEnv, MCP_CALL_COMPLETED, McpBroker } from '../mcp/broker.js';
import { EstateRelay, type EstateUnitScope } from '../mcp/estate-relay.js';
import { visibleDeps } from '../knowledge/package.js';
import { SourceProjector } from '../knowledge/projector.js';
import { TrackerAddresses } from '../knowledge/trackers/addresses.js';
import { TrackerProjector } from '../knowledge/trackers/projector.js';
import { unitTrackerIds } from '../knowledge/trackers/visible.js';
import { McpCallRecordFile } from '../mcp/call-records.js';
import { emitOnBus, type BusEvent } from '../core/bus.js';
import { McpRegistry } from '../mcp/registry.js';
import { daemonRunFence } from '../mcp/run-fence.js';
import { McpRegistryStore } from '../mcp/registry-store.js';
import { resolveSecret } from '../mcp/secrets.js';
import { DataGate } from '../knowledge/gate/gate.js';
import { SourceReadLog } from '../knowledge/gate/record.js';
import { ToolboxBinary, toolboxRunRoot } from '../knowledge/adapters/toolbox/binary.js';
import { ToolboxSupervisor } from '../knowledge/adapters/toolbox/supervisor.js';
import { platformSecretStore } from '../mcp/secrets.js';
import { redactingStream, requestLogSerializers } from './log-redact.js';
import { LocalModelsStore } from '../local-models/store.js';
import { startProjectBus, MEMBERSHIP_ATTACHED, membershipAttachedKey } from '../projects/events.js';
import { startInteractiveWsRelay, registerInteractiveEventRoutes } from '../interactive/ws-relay.js';
import { startTeamWsRelay } from '../team/ws-relay.js';
import { AskPathIndex } from './ask-paths.js';
import { AskRelay } from './ask-relay.js';
import { MembershipIndex } from '../projects/membership-index.js';
import { writeRunEvidencePointer } from '../projects/charter.js';
import {
  engineBenchesUnclassifiedSeats, CoreAdapter, readNewWorkSeats, type McpEngineGate } from '../core/adapter.js';
import type { Actor, CoreEvent, LaunchRunInput, SessionView, SharedChangedFrame } from '../core/types.js';
import { resolveCursorUnit } from '../core/cursor.js';
import {
  STALL_DETECTED_ACTION,
  STALL_ESCALATED_ACTION,
  StallFrameIndex,
  stallFrameAction,
} from './stall-frame-index.js';
import { SeatHealthTracker } from './seat-health.js';
import { auditSeatBenchStore, readSeatBenchEntries } from './seat-bench-trail.js';
import { workerChecksFor } from './seat-compatibility.js';
import { rosterWithStandingFactory } from './roster-standing.js';
import { ManagedSeats } from './managed-seats.js';
import { registerLoginCleanup, SeatContainerStatus, seatLoginDepsFor, stateHomeOfStore } from './seat-container-login.js';
import { ChatTurnIndex } from './chat-turns.js';
import { ChatTranscriptStore } from './chat-transcripts.js';
import { sweepDeliveredWorktree } from './worktree-sweep.js';
import { installEndpointManifestHook } from './endpoint-manifest.js';
import { WorkerStallWatchdog } from './stall-watchdog.js';
import { ChatAttachmentStore } from './chat-attachments.js';
import { ChatHistoryStore } from './chat-history.js';
import { canRecordHeldLaunch, markDocumentRun, recoverDocumentRuns } from './document-run-owner.js';
import { RunLivenessSampler } from './run-liveness.js';
import { resumeRunningCampaigns } from '../campaign/boot-resume.js';
import { resumeOrphanedRuns } from '../core/run-boot-resume.js';
import { endOrphanedAskTurns } from './ask-boot-close.js';
import { StandingOrderStore } from '../standing-orders/store.js';
import { StandingOrderEvaluator, type GateFact } from '../standing-orders/evaluator.js';
import { registerStandingOrderRoutes } from '../standing-orders/routes.js';
import { WatchRegistry } from '../watch/registry.js';
import { makeDiscoverySource } from './discovery-source.js';
import { registerWatchRoutes } from './watch-routes.js';
import type { SearchService } from './search-routes.js';
import { callEstateTool } from '../core/estate-mcp-client.js';
import { seatParser } from '../standing-orders/parse.js';
import { registerGateHistoryRoute, runBand, runPreset, runProject } from '../standing-orders/history.js';
import { WorkingDocService, workingDocStep, type RunFacts } from '../working-doc/service.js';
import { PersonNotesIndex } from '../working-doc/notes-index.js';
import { WorkingDocStore } from '../working-doc/store.js';
import { isWorkingDoc as isWorkingDocAt } from '../interactive/chat-events.js';
import { DocBindingStore } from '../interactive/doc-binding.js';
import { LandingRecordStore } from '../interactive/landing-record.js';
import { InteractiveHandoffLedger } from '../interactive/ledger.js';
import { docVersionsOf, reconcileBoundAttempts, recoveredLaunchDetail } from '../interactive/proposal-create.js';
import type { BoundOutcome } from '../interactive/draft-events.js';
import { bridgeBackend } from '../working-doc/bridge-backend.js';
import { registerWorkingDocRoutes } from '../working-doc/routes.js';
import { projectDocsRoot as workingDocRoot } from '../interactive/project-root.js';
import { jobTitle as workingDocTitle } from './job-title.js';
import { DEFAULT_PROJECT_ID as WORKING_DOC_DEFAULT_PROJECT } from '../projects/default-project.js';
import { busRows, openPlanGateRisk } from '../team/routes.js';
import { isSteeringAuthorRun } from './steering-landing.js';
import { applyWorkerConfigRoot, engineWorkerHome } from './seat-signin.js';
import { applyEnvSettings } from '../core/env-settings.js';
import { builtinPresetSkillRefs, coreSkillRefs, registeredSkillRefs } from '../skills/core-closure.js';
import type { PluginSource } from '../skills/plugin-source.js';
import { assertSkillsRootFenced } from '../skills/root-fence.js';
import { SkillsRuntime, isPublishingPlaceholder } from '../skills/runtime.js';
import { SkillUsageRecorder } from '../skills/usage.js';
import { SKILLS_SNAPSHOT_ENGINE_ENV } from '../skills/engine-env.js';
import { assertWickedRootsOutsideStateHome, StateHomeWatch } from '../projects/state-home-preflight.js';
import { resolveSkillsRoot, SkillsStore } from '../skills/store.js';
import { uvSyncBaseline, type VenvProvisioner } from '../skills/venv.js';
import {
  DEFAULT_WORKER_STALL_ESCALATE_MINUTES,
  DEFAULT_WORKER_SILENT_TURN_MINUTES,
  DEFAULT_WORKER_STALL_MINUTES,
} from '../core/types.js';
import { daemonSignalLog } from '../core/daemon-signal-log.js';
import { latestDraftRender } from '../interactive/draft-skill.js';
import { refreshProjectGraphsForRepo, sweepProjectGraphsForReaders } from '../projects/auto-refresh.js';
import { RepoWatcher, repoWatchEnabledByEnv } from '../projects/repo-watch.js';
import { registerRepoWatchRoutes } from '../projects/repo-watch-routes.js';
import { noStandInsKind } from './stand-in-scope.js';
import { consentFor } from '../core/stand-in.js';
import { benchForAppsTurn } from '../core/engine-roster.js';

/** The daemon's own actor on the audit trail (`run.delivered`, `run.ended`, the onboarding `run.launched`). */
const DAEMON_ACTOR: Actor = { id: 'daemon', kind: 'system', trust: 'admin' };
const SCHEDULE_ACTOR: Actor = { id: 'workflow-schedule', kind: 'system', trust: 'operator' };
/** The stall watchdog acts on runs by itself, so its audit lines name IT, not the daemon. */
const STALL_WATCHDOG_ACTOR: Actor = { id: 'stall-watchdog', kind: 'system', trust: 'admin' };

/** One header value (Node joins repeats into an array only for a few names; take the first). */
function header(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The bundled studio SPA lives at `dist/studio` next to the compiled server
 * (`dist/api/server.js` → `../studio`). See DES-STUDIO-SERVING-001 §2.3/§3.1
 * and `scripts/bundle-studio.mjs`, which copies the installed `wicked-studio`
 * package's `dist/` there (the SPA is its own product since the #98 carve —
 * github.com/mikeparcewski/wicked-studio — consumed as a dist artifact).
 */
export function defaultStudioRoot(): string {
  return fileURLToPath(new URL('../studio', import.meta.url));
}

export interface CreateServerOptions {
  /** DES-CHAT-ARTIFACTS-001 §13 A2: run the chat-artifacts TEST configuration (every operation resolves; Go records a
   *  stub dispatch and starts nothing). Absent: `WICKED_CHAT_ARTIFACTS_STUB=1` decides. */
  chatArtifactsStub?: boolean;
  /** Override the studio asset root (tests point this at a temp fixture dir). */
  studioRoot?: string;
  /**
   * Opt-in governed answering of wicked-interactive first-draft generation (task #86 spike,
   * Phase 7c). When enabled, a durable subscriber answers `wicked.interactive.doc.created`
   * (kind:source) with a governed `interactive-draft` run that ends in
   * `wicked.interactive.draft.completed`; when absent (the default), interactive's own assist
   * loop remains the answerer and crew never touches that bus traffic.
   */
  interactiveDraftEvents?: {
    enabled: boolean;
    /** The bus db; omit for the one the adapter handed its engine (`busDbPath`, core/bus.ts). */
    dbPath?: string;
    /** Poll cadence, ms (tests shorten it). */
    pollIntervalMs?: number;
    /** Heartbeat narration cadence, ms (default 15000). */
    heartbeatMs?: number;
    /** Durable replay-dedup ledger path (default ~/.wicked-crew/interactive-draft-ledger.json). */
    ledgerPath?: string;
    /** Where governed workers write finished drafts (default ~/.wicked-crew/interactive-drafts). */
    draftDir?: string;
    /** Seat roster override (JSON array); omit for the production council roster. */
    clisJson?: string;
    /** Docs-root resolver override (tests); default = per-project `interactiveRoot` setting. Used
     *  to READ the create-time grounding sidecar (F-046). */
    resolveDocsRoot?: (projectId: string | undefined) => string;
  };
  /**
   * Opt-in governed answering of wicked-interactive STRUCTURAL edits (task #86, Phase 7c final
   * leg). When enabled, a durable subscriber answers `wicked.interactive.feedback.processed`
   * (awaiting_structural > 0) with a governed `interactive-edit` run that ends in
   * `wicked.interactive.edit.completed` — after a deterministic INV-2 pre-emit self-check;
   * when absent (the default), interactive's own assist loop remains the answerer.
   * Deterministic (content/style/remove) edits never reach this seam at all: the model-free
   * service applies those instantly and hands off only the structural remainder.
   */
  interactiveEditEvents?: {
    enabled: boolean;
    /** The bus db; omit for the one the adapter handed its engine (`busDbPath`, core/bus.ts). */
    dbPath?: string;
    /** Poll cadence, ms (tests shorten it). */
    pollIntervalMs?: number;
    /** Heartbeat narration cadence, ms (default 15000). */
    heartbeatMs?: number;
    /** Durable replay-dedup ledger path (default ~/.wicked-crew/interactive-edit-ledger.json). */
    ledgerPath?: string;
    /** Where handoff files land and workers write edited fragments
     *  (default ~/.wicked-crew/interactive-edits). */
    editDir?: string;
    /** Seat roster override (JSON array); omit for the production council roster. */
    clisJson?: string;
    /** Docs-root resolver override (tests); default = per-project `interactiveRoot` setting.
     *  Used ONLY as the demo-kind gate — a demo doc's step feedback is declined honestly. */
    resolveDocsRoot?: (projectId: string | undefined) => string;
  };
  /**
   * Opt-in governed answering of wicked-interactive's conversational ITERATION asks
   * (CREW-UX-5, the doc thread's plain send). When enabled, a durable subscriber answers
   * `wicked.interactive.chat.posted` (role:user, existing kind:source doc, not an in-flight
   * doc, not a feedback-batch echo) with a governed `interactive-chat` run —
   * understand-the-ask → revise — that ends in `wicked.interactive.draft.completed` (the
   * service lands the revised full HTML as a generated version). Asks on a busy doc queue
   * FIFO per doc. When absent (the default), the topic goes unanswered — the pre-CREW-UX-5
   * state.
   */
  /**
   * Opt-in governed theme learning (DES-artifact-editor-plugins §7.6, EP-C4): a durable subscriber
   * answers `wicked.interactive.theme.learned` with one `interactive-theme` run that reads the
   * grabbed render in place and writes design tokens; crew validates shape, grammar and contrast
   * and writes them THROUGH interactive (`PUT /d/:doc/api/theme/learned {tokens, apply:true}`).
   * Shares the edit seam's ledger and handoff root. When absent, a grab learns nothing.
   */
  interactiveThemeEvents?: {
    enabled: boolean;
    dbPath?: string;
    pollIntervalMs?: number;
    heartbeatMs?: number;
    clisJson?: string;
    resolveDocsRoot?: (projectId: string | undefined) => string;
  };
  /**
   * Opt-in governed document reviews (DES-artifact-editor-plugins §7.6, EP-C2): a durable subscriber
   * answers `wicked.interactive.review.requested` with one read-only `interactive-review` run (the
   * four reviewers; the document's own authors are kept out of the roster and the judge choice),
   * records one wicked-ledger verdict row per reviewer and announces `review.completed` from the
   * record. Shares the edit seam's ledger and handoff root. When absent, a request goes unanswered.
   */
  interactiveReviewEvents?: {
    enabled: boolean;
    dbPath?: string;
    pollIntervalMs?: number;
    heartbeatMs?: number;
    clisJson?: string;
    resolveDocsRoot?: (projectId: string | undefined) => string;
  };
  interactiveChatEvents?: {
    enabled: boolean;
    /** The bus db; omit for the one the adapter handed its engine (`busDbPath`, core/bus.ts). */
    dbPath?: string;
    /** Poll cadence, ms (tests shorten it). */
    pollIntervalMs?: number;
    /** Heartbeat narration cadence, ms (default 15000). */
    heartbeatMs?: number;
    /** Durable replay-dedup ledger path (default ~/.wicked-crew/interactive-chat-ledger.json). */
    ledgerPath?: string;
    /** Where head snapshots land and workers write revisions (default ~/.wicked-crew/interactive-chats). */
    chatDir?: string;
    /** Seat roster override (JSON array); omit for the production council roster. */
    clisJson?: string;
    /** Queue-drain sweep cadence, ms (tests shorten it). */
    queueSweepMs?: number;
    /** Post-completion landing-gate timeout, ms (tests shorten it). */
    landingGateMs?: number;
    /** Docs-root resolver override (tests); default = per-project `interactiveRoot` setting. */
    resolveDocsRoot?: (projectId: string | undefined) => string;
  };
  /**
   * The project bus seam (DES-PROJECT-001 §4/§5.2). DEFAULT-ON, unlike the opt-in seams
   * above: the ADR's event vocabulary and the live activity bridge are part of the surface, not
   * an integration experiment — but the posture stays LOUD-non-fatal (no wicked-bus / broken db
   * ⇒ project CRUD works, events don't ride). `disabled: true` turns the whole seam off (tests).
   */
  projectEvents?: {
    disabled?: boolean;
    /** The bus db; omit for the one the adapter handed its engine (`busDbPath`, core/bus.ts). */
    dbPath?: string;
    /** Poll cadence for the /ws activity bridge, ms (tests shorten it). */
    pollIntervalMs?: number;
  };
  /**
   * F-042/F-043 — what the spawned wicked-interactive bridge is told about THIS daemon. The pool
   * always exports `WICKED_CREW_API` (the daemon's bound origin); `busDataDir` is the directory of
   * the bus db the interactive seams read, exported as `WICKED_BUS_DATA_DIR` so the bridge emits
   * where the seams read. `null`/omitted = not exported (the CLI passes null only when `--bus-db`
   * names a file wicked-bus cannot be pointed at through a data dir).
   */
  interactiveBridge?: {
    busDataDir?: string | null;
    /** Test seam: how a bridge is started (crew#2206 drives the whole create through a stand-in). */
    spawn?: BridgePoolIo['spawn'];
  };
  /**
   * DES-MERGE-001 §5.4/§6.1 (slice 3) — the interactive /ws relay. DEFAULT-ON: every
   * wicked.interactive.** bus event is bridged onto the /ws stream as an `interactiveEvent`
   * frame so the studio needs exactly ONE socket. `disabled: true` turns it off (tests).
   */
  /**
   * DES-TEAMING-002 §4.5 (T8) — the team-row → `/ws` relay (`teamEvent` frames). Armed
   * when the adapter hands the engine a bus (`busDbPath`); `disabled: true` turns it off.
   */
  teamWsRelay?: {
    disabled?: boolean;
    /** Poll cadence, ms (tests shorten it). */
    pollIntervalMs?: number;
  };
  /**
   * The watch registry (DES-TRIGGER-REGISTRY-001, TR-W5a): advisory key-point checks over the
   * daemon fan-in, relayed as `watchEvent` frames. Arms only where the engine holds a bus;
   * `disabled: true` turns it off (health then says watching is not configured).
   */
  watch?: {
    disabled?: boolean;
    entriesDir?: string;
    pollIntervalMs?: number;
    flushMs?: number;
    tickMs?: number;
  };
  interactiveWsRelay?: {
    disabled?: boolean;
    /** The bus db; omit for the one the adapter handed its engine (`busDbPath`, core/bus.ts). */
    dbPath?: string;
    /** Poll cadence, ms (tests shorten it). */
    pollIntervalMs?: number;
  };
  /**
   * The identity/actor seam (task #88). Omit for full env/file resolution:
   * OFF by default (the local loopback deployment — nothing changes), REQUIRED
   * under `WICKED_RUNTIME=team` or `WICKED_CREW_AUTH=required`. See
   * `src/api/auth.ts` + docs/auth.md.
   */
  auth?: AuthOptions;
  /** Audit-trail path override (tests). Default `~/.wicked-crew/audit.log` / `WICKED_CREW_AUDIT_LOG`. */
  auditPath?: string;
  /** Eval-run-history root override (tests). Default the state home's `evals/` /
   *  `WICKED_CREW_EVAL_STORE`. Symmetric with `auditPath` — a createServer-driven test isolates its
   *  eval history here instead of writing the operator's real `~/.wicked-crew/evals/`. */
  evalStoreRoot?: string;
  /** (crew#720) The final-codebase zip root override (tests). Default `<state home>/artifacts/runs`. */
  codebaseArchiveRoot?: string;
  // (The crew#274 §3 seat-health `--version` recovery probe is retired — perf recon fix #3.
  // Readiness lives engine-side as the wicked-core#355 dispatch bench; the tracker recovers a
  // seat on its next real `ok` output. The `seatHealthProbe` option is gone with it.)
  /**
   * The worker stall watchdog (crew#287 detection + crew#341 escalation). For every run whose
   * engine status is `executing`, the daemon tracks the last CoreEvent observed on its own
   * relay (any frame for that run, `unitOutputDelta` included); silence past
   * `workerStallMinutes` (setting, default 15) broadcasts ONE synthetic
   * `{ type: "workerStalled", session, ord?, quietForMs }` frame on /ws per quiet period and
   * logs at warn. Any new event re-arms. Detection never touches the run.
   *
   * ESCALATION (crew#341) is ON BY DEFAULT as of perf#4 (`workerStallEscalateMinutes`
   * defaults to 30; an explicit 0 — setting or `escalateMinutes` override — disarms): a run
   * still silent past the threshold gets one action per quiet period — `reassign` (default:
   * recycle the wedged cursor unit via the engine's `reassignUnit`, routed to a DIFFERENT
   * seat from the run's pool when one is available, budgeted per run by
   * `workerStallMaxEscalations`) or `notify` (fail-loud `needsYou` frame, run untouched) —
   * each reported on a `workerStallEscalated` /ws frame and audited as `run.stall.escalated`.
   *
   * `enabled` defaults to ON in the daemon and OFF under a test runner (VITEST /
   * NODE_ENV=test), the seat-health-probe posture.
   */
  /** The seats' standing (tests: a sign-in answer instead of the credential-file heuristic and
   *  the live auth-status probes, so admission is host-independent). */
  seats?: {
    signedIn?: (seatKey: string, workerRoot?: string) => boolean | null;
  };
  /**
   * TEST SEAM (crew#1155): the engine gate the MCP broker judges calls with. Default: the linked
   * engine's (`CoreAdapter.mcpEngineGate()`). Only core's carriers mint a capability token, so a
   * server-level test of a brokered call hands its own gate here.
   */
  mcpEngineGate?: () => McpEngineGate | null;
  /**
   * The repo watcher (crew-0183): keeps each onboarded repo's code map current with no click. ON in the daemon
   * (unless `WICKED_CREW_REPO_WATCH=off`), OFF under a test runner unless a test opts in; its routes and the
   * `/diagnostics.repoWatch` block are there either way.
   */
  repoWatch?: { enabled?: boolean };
  stallWatchdog?: {
    enabled?: boolean;
    /** Sweep cadence, ms (default 30 s; tests shorten it). */
    sweepIntervalMs?: number;
    /** Threshold override, minutes — bypasses the settings read (tests). */
    stallMinutes?: number;
    /** Escalation-threshold override, minutes — bypasses the settings read (tests). */
    escalateMinutes?: number;
    /** Escalation-action override — bypasses the settings read (tests). */
    escalateAction?: 'reassign' | 'notify';
    /** Per-run automatic-reassign budget override — bypasses the settings read (tests). */
    maxEscalations?: number;
    /** Silent-turn rung override, minutes (crew#972) — bypasses the settings read (tests). */
    silentTurnMinutes?: number;
    /** Process-liveness override (crew#629): default = the daemon's own process tree
     *  (`RunLivenessSampler`); tests pass a stub or `null` (frame-only clock). */
    busy?: ((runIds: string[]) => Promise<ReadonlyMap<string, string>>) | null;
  };
  /**
   * The background delivery-derivation cache's sweep (GET /runs p99): every `sweepIntervalMs`
   * (default 30 s = `WORKTREE_CLEAN_TTL_MS`) the daemon re-derives every candidate run's
   * stranded/vacuous/none label through a ≤3-wide git pool, so the run DTOs only ever READ a
   * cache and the list fan-out never spawns git. `enabled` defaults to ON in the daemon and OFF
   * under a test runner (VITEST / NODE_ENV=test), the seat-health-probe posture — the
   * terminal-frame warm is always on (event-driven, not a timer).
   */
  /** DES-learn-workflow §5.3: the learn schedule's tick. ON in the daemon, OFF under a test runner
   *  (the deliveryCache posture); tests drive `LearnScheduler.sweep()` directly. */
  learnSchedule?: {
    enabled?: boolean;
    sweepIntervalMs?: number;
  };
  /** DES-RUNS-REVIEW-001 §2: the workflow schedules' tick (the run review every 2 days by default). ON in the
   *  daemon, OFF under a test runner; tests drive `WorkflowScheduler.sweep()` directly. */
  workflowSchedules?: {
    enabled?: boolean;
    sweepIntervalMs?: number;
  };
  deliveryCache?: {
    enabled?: boolean;
    /** Sweep cadence, ms (tests shorten it). */
    sweepIntervalMs?: number;
  };
  /**
   * The skills seam (skills keystone): at boot the daemon seeds `<state home>/skills` — the ONE
   * root, not a setting (codex round 5) — from the LIVE installed wicked-garden plugin, publishes a
   * first immutable snapshot when none exists (its `views/copilot/` generated alongside), and
   * exports `WICKED_SKILLS_SNAPSHOT` for the engine. It never writes into the user's own CLI
   * directories (design v3.2 §1): the boot REFUSES (`SkillsRootUnfencedError`) a root whose
   * canonical path leaves the state home or lands inside one. `disabled: true` registers the
   * routes without a store (they answer 503) —
   * the manifest collector and tests that must not touch a plugin cache use it. `source` /
   * `provisionVenv` aim a test at a fixture plugin root and a provisioner that spawns nothing
   * (`noVenv`) — a boot test must never run the host's `uv` or download anything; production omits
   * both (live discovery, `uvSyncBaseline`).
   */
  skills?: {
    disabled?: boolean;
    source?: () => PluginSource | null;
    provisionVenv?: VenvProvisioner;
    /**
     * crew#1145: run the boot ladder AFTER `createServer` returns instead of inside it — the daemon
     * listens first and the skills seam reports `publishing` until the ladder lands. Every engine
     * launch (run, resume, gate answer, campaign, reassign) waits for it through the adapter's launch
     * gate, and the `/skills` routes wait too, so nothing reads the engine input before the ladder
     * decided it. `wicked-crew serve` sets it; tests that read the seam right after `createServer`
     * leave it off (or await `app.skillsBootSettled()`).
     */
    background?: boolean;
  };
  /**
   * Chat citation verification (crew#561). DEFAULT-ON: every terminal `chatReply` of a chat with
   * read roots has its cited paths, `path:line` / `path:symbol` refs and commit SHAs checked
   * against those roots, and the verdicts ride `/ws` as one `chatCitations` frame. The pass runs
   * AFTER the reply is broadcast, so it never delays an answer, and it is bounded (see
   * `chat-citations.ts`). `disabled: true` turns it off; `deps` / `limits` let a test drive it
   * without a repo, a git or the default budget.
   */
  chatCitations?: {
    disabled?: boolean;
    deps?: ChatCitationDeps;
    limits?: VerifyOptions;
  };
}

/**
 * Per-stage boot timings, ms (crew#741): where a slow boot's seconds went, instead of one
 * `startupMs`. EXCLUSIVE stages that sum to the boot: `setup`, `skills`, `venv`, `routes`,
 * `studio`, `listen` here; `wicked-crew serve` prepends `preflight` and `engine`. The key set is
 * open — a harness reads the stages it knows.
 */
export type BootStages = Readonly<Record<string, number>>;

/**
 * A lap clock for the boot: `lap(name)` closes the stage that ran since the previous lap (or since
 * construction) and rounds it to whole ms; `set` records (or corrects) a stage measured elsewhere —
 * a re-`set` key keeps its position. Stages are reported in the order they were first recorded.
 */
export class BootStageClock {
  private readonly stages: Record<string, number> = {};
  private mark = performance.now();

  lap(name: string): number {
    const now = performance.now();
    const ms = Math.max(0, Math.round(now - this.mark));
    this.stages[name] = ms;
    this.mark = now;
    return ms;
  }

  set(name: string, ms: number): void {
    this.stages[name] = Math.max(0, Math.round(ms));
  }

  snapshot(): BootStages {
    return { ...this.stages };
  }

  /** One human line: `setup 12ms · skills 1203ms · venv 0ms · …` */
  describe(): string {
    return Object.entries(this.stages)
      .map(([name, ms]) => `${name} ${ms}ms`)
      .join(' · ');
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** crew#741 — the boot's stage clock; `startServer` adds `listen` and hands the snapshot back. */
    bootStages?: BootStageClock;
    /** crew#1145 — settles once the skills boot ladder landed (at once when it ran inline or the seam is off). */
    skillsBootSettled?: () => Promise<void>;
  }
}

export async function createServer(
  adapter: CoreAdapter,
  options?: CreateServerOptions,
): Promise<ReturnType<typeof Fastify>> {
  const bootClock = new BootStageClock();
  // The diagnostics error ring: a tee on the pino stream that keeps the last ~20 error-level
  // lines in memory (crew has no log file of its own — stdout belongs to whoever launched the
  // daemon), surfaced read-only on GET /diagnostics. Built before Fastify so the logger's
  // destination IS the tee — no second logging channel to keep in step.
  const errorRing = new ErrorRing();
  // crew#2206: set once the auth mode is known (below); the router consults it on every request.
  let bridgeCredentials: BridgeCredentials | undefined;
  const app = Fastify({
    // The interactive bridge's base is `<origin>/_bridge/<per-spawn key>`: route it as the daemon path, key remembered.
    rewriteUrl: (req) => (bridgeCredentials === undefined ? (req.url ?? '/') : bridgeRewriteUrl(req)),
    logger: {
      level: process.env['LOG_LEVEL'] ?? 'info',
      stream: redactingStream(teeStreamWithErrorRing(errorRing)),
      // (crew#2186) `/ws?access_token=` carries the bearer in the URL: no request line prints it.
      serializers: requestLogSerializers,
    },
    // DES-CHAT-ARTIFACTS-001 A2: a proposal id is `<chat id>:<turn uuid>` and a chat id may be 128 characters, so a
    // path parameter may be up to 165 (Fastify's default limit is 100). Generous, still bounded. Under
    // `routerOptions`: the top-level key printed Fastify's FSTDEP022 deprecation on every boot (first-run P9).
    routerOptions: { maxParamLength: 256 },
  });
  // crew#2225: boot tasks that read a document through the interactive bridge wait for the bind (the bridge is given the
  // daemon's origin, which `listen` fixes). `onListen` fires after `listen` only; a daemon driven by `inject` never binds
  // and so never runs them. A task that throws is logged, never fatal to the boot.
  const listenTasks: Array<() => void> = [];
  const afterListen = (task: () => void): void => { listenTasks.push(task); };
  app.addHook('onListen', async () => {
    for (const task of listenTasks) {
      try { task(); } catch (err) { app.log.warn(`[boot] a start-up task after listen failed: ${err instanceof Error ? err.message : String(err)}`); }
    }
  });
  // TH-11: accumulate the route table as it registers — the endpoint manifest's one source of
  // truth. Installed FIRST because fastify only fires onRoute for routes added after the hook
  // exists. Read via `app.endpointManifest` (scripts/generate-endpoint-manifest.ts + the drift
  // test); costs one array push per route at boot, nothing per request.
  app.decorate('endpointManifest', installEndpointManifestHook(app));
  // FINDINGS B1/B2/C3a backstop: no home path leaves the read-only diagnostic routes, even one a new row forgets to scrub.
  // NOT `/roster`: its rows are launch inputs (studio sends them back verbatim as `POST /runs` `clisJson`), so a seat's
  // binary under the home dir must keep its real path there (macOS CI caught `~/…/node` failing to spawn).
  registerUiTextScrub(app, [`${API_PREFIX}/health`, `${API_PREFIX}/diagnostics`, `${API_PREFIX}/system`]);
  const gateCache = new GateCache(app.log);
  // Standing orders (behaviour 10): armed once the routes (and so THE gate decision path) exist;
  // the event relays above it read it late-bound.
  let standingOrderEvaluator: StandingOrderEvaluator | null = null;
  // The watch registry (TR-W5a): built after the relays below; the fan-in and the watchdog tee
  // read it late-bound, exactly as they read the standing-orders evaluator.
  let watchRegistry: WatchRegistry | null = null;
  // DC-S4b: the studio chat recorder, handed back by `registerRoutes` below (it needs the service built there).
  let chatDecisionRecorder: ChatDecisionRecorder | null = null;
  // DES-CHAT-ARTIFACTS-001 §4.2 (A2): the proposal resolver (built with the routes), fed from the reply fold below.
  let chatProposals: import('./chat-proposals.js').ChatProposals | null = null;
  // `GET /search`'s index, handed back by `registerRoutes` below; the frame fan-in feeds it late-bound.
  let searchService: SearchService | null = null;
  // DC-S7: considered · set aside · cited — the rule reads behind the citation verifier, the unit hook
  // and the chat open/send paths (built by `registerRoutes`).
  let considerations: ConsiderationService | null = null;
  const elicitationCache = new ElicitationCache();
  const askServer = new AskServer({ adapter });
  const terminals = new TerminalHub();
  // Per-seat runtime health (crew#274): folded from the single CoreEvent subscription below,
  // surfaced on GET /roster, recovered by the low-frequency probe armed further down.
  const seatHealth = new SeatHealthTracker({
    signalLog: daemonSignalLog,
    log: (m) => app.log.warn(m),
  });
  // THE roster accessor (F-RECON-002/003, `api/roster-standing.ts`): the registry roster WITH this
  // tracker's standing, built ONCE and handed to every launch path — the routes (below, through
  // `runtime.rosterWithStanding`), the four interactive seams (`roster`), and the adapter's own
  // launches (`setRosterProvider` → `seatsForWorkflow` / `wicked-crew start`). Read at call time,
  // so a seat signed in from the Agents page is eligible on the very next launch.
  // wicked-crew#1705: hold roster admissions from setup until the background ladder settles.
  let skillsLanded = options?.skills?.disabled === true || options?.skills?.background !== true;
  const seatHome = stateHomeOfStore((adapter as { dbPath?: unknown }).dbPath) ?? crewStateHome();
  const managedSeats = new ManagedSeats(seatHome);
  const workerChecks = workerChecksFor(process.env, seatHome);
  if (workerChecks) {
    app.addHook('onReady', async () => { workerChecks.start(); });
    app.addHook('onClose', async () => { workerChecks.close(); });
  }
  const rosterWithStanding = rosterWithStandingFactory({
    seatHealth,
    ...(workerChecks ? { workerChecks } : {}),
    managedSeats,
    skillsLanded: () => skillsLanded,
    ...(options?.seats?.signedIn !== undefined ? { signedIn: options.seats.signedIn } : {}),
    // The broker status cache reads the gateway the ENGINE arms (beside this adapter's store),
    // the same dir the sign-in routes pass (agy crew-r1).
    containerStatus: new SeatContainerStatus(seatLoginDepsFor((adapter as { dbPath?: unknown }).dbPath)),
    // The cluster reachability check reads the same state home as `/system` and the sign-in routes.
    ...((home) => (home !== null ? { stateHome: home } : {}))(stateHomeOfStore((adapter as { dbPath?: unknown }).dbPath)),
  });
  registerLoginCleanup(app, seatLoginDepsFor((adapter as { dbPath?: unknown }).dbPath));
  // Runtime-guarded, not typed away: the integration suites drive `createServer` over PARTIAL fake
  // adapters (cast to `CoreAdapter`) that never grew this method — the real adapter always has it.
  if (typeof (adapter as { setRosterProvider?: unknown }).setRosterProvider === 'function') {
    adapter.setRosterProvider(rosterWithStanding);
  }

  // The identity/actor seam (task #88). Resolved ONCE, before any hook exists:
  // a malformed token file or a configured-but-unimplemented OIDC block must
  // fail the boot here, never a request mid-flight. In the default local mode
  // this reads no file and installs a hook that only pins the local actor.
  const auth = resolveAuth(options?.auth, (m) => app.log.warn(m));
  if (auth.mode === 'required') bridgeCredentials = new BridgeCredentials();
  if (auth.mode === 'required') {
    app.log.info('auth REQUIRED: bearer tokens enforced on /api/v1 and /ws');
  }
  const audit = new AuditLog(options?.auditPath, (m) => app.log.warn(m));
  app.addHook('onClose', async () => {
    await audit.flush(); // don't lose the trail's tail on shutdown
  });
  // crew#1071: the engine's bench of a seat (out of quota, signed out at work time) is restored
  // from the trail for the rest of its window before anything can launch, and every bench and
  // early lift from now on is written there. Best-effort: an unreadable trail boots with no bench.
  try {
    seatHealth.hydrateBenches(await readSeatBenchEntries(audit));
  } catch (err) {
    app.log.warn(
      `[roster] seat bench hydrate failed (a seat benched before this boot reads eligible until its next refusal): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  seatHealth.attachBenchStore(auditSeatBenchStore(audit));

  // The eval RUN history behind `/testing/evals[/:id]` — rooted under the daemon's resolved state
  // home (so a `--db`-isolated daemon keeps its eval history isolated too), synchronous writes, no
  // shutdown flush to await (each run persists inline before its POST answers). The `evalStoreRoot`
  // option lets a createServer-driven test isolate its history off the real home (symmetric with
  // `auditPath`); production omits it and resolves through the state-home seam.
  const evalStore = new EvalRunStore(options?.evalStoreRoot, (m) => app.log.warn(m));
  // The default evals (DES-DEFAULT-EVALS-001) keep their history beside it, in `<eval store root>/default`.
  const defaultEvalStore = new DefaultEvalStore(join(options?.evalStoreRoot ?? defaultEvalStoreRoot(), 'default'));

  // Seat sign-in: export the persisted worker-config root as WICKED_WORKER_HOME at boot (the
  // PUT /settings route re-applies it on every change). The engine reads the env PER SPAWN
  // (acp_runner.rs claude_worker_home), so boot + on-change application is sufficient — no
  // engine restart is ever needed. settings.json is the source of truth when it names a root;
  // unset/empty restores the env this process booted with (an operator-exported
  // WICKED_WORKER_HOME — or the test harness's hermetic arming, crew#396 — survives), falling
  // back to the engine default ~/.wicked-worker when the process booted without one.
  const bootSettings = await adapter.getSettings();
  applyWorkerConfigRoot(bootSettings.worker_config_root);
  // The Advanced settings (crew#2013) — council size and stagger included: the same boot + on-change
  // env seam. A variable the host environment set is left alone (core/env-settings.ts).
  applyEnvSettings(bootSettings);
  // Local model backends (core#2204 follow-up): the saved declaration's TOML and key variables are exported BEFORE the
  // daemon takes a launch, so the first gateway provision already serves them. A failure is a warning, never a boot error.
  await new LocalModelsStore(platformSecretStore()).apply().catch((e: unknown) => app.log.warn(`local models: not exported at boot (${e instanceof Error && e.name === 'Error' ? e.message.slice(0, 120) : 'see the declaration file'})`));

  // The skills seam (skills keystone): boot-time only — there is NO skills setting to re-apply on
  // PUT /settings (codex round 5: `skills_root` and its env override are retired). The store hangs
  // off `<state home>/skills` (never a `~/.wicked-crew` literal, crew#353), and the boot ASSERTS the
  // root is fenced before the store exists: canonically inside the state home, outside every user
  // CLI directory, not a symlink — a violation is a daemon start error (`SkillsRootUnfencedError`,
  // skills/root-fence.ts). The worker Read fence is core's explicit denylist of state-home subtrees
  // (v3.1 §1; tests/fixtures/state-home-subtrees.json is the shared registry), with the resolved
  // snapshot the one non-denied path; the core-by-reference closure is seeded from the workflow
  // catalog the daemon serves (built-ins + user-registered), read at use time so a later
  // registration counts at the next publish. `apply` never throws and never fails open: no
  // installed plugin is the logged fallback (engine input unset); a blocked first publish or a
  // corrupt root points the engine at a refusal path so launches fail loudly (skills/runtime.ts).
  // Awaited: a first publish provisions the baseline env before it returns.
  //
  // wicked-core#411 / crew#497 (F-RC1-011): a `WICKED_*` root variable pointed INSIDE the state
  // home is a configuration error the boot REFUSES — the same posture as an unfenced skills root
  // below. The rig set `WICKED_WORKFLOWS_DIR=<state home>/workflows`: crew seeded the interactive-*
  // drop-in defs there, the fence's registry could not classify the entry, and every worker launch
  // was refused — discovered at each run's first worker. Judged here, before any seam creates
  // anything under those roots (`serve` asserts the same rule before the engine spawns).
  assertWickedRootsOutsideStateHome(process.env, crewStateHome());
  // crew#741: everything above (logger, settings, roots) is `setup`; the skills seam is its own
  // stage, with the provisioner's time (`venv`) read from the store and carved OUT of it — `0`
  // when the baseline env already carried its verified ready marker (`SkillsStore.ensureVenv`'s
  // fast path), which is the acceptance that a boot on an unchanged baseline re-runs no `uv sync`.
  bootClock.lap('setup');
  let skillsRuntime: SkillsRuntime | undefined;
  let skillsStore: SkillsStore | undefined;
  // crew#1145: the background boot ladder, when `skills.background` is set — `null` when it ran inline.
  let skillsBoot: Promise<void> | null = null;
  // X-MIG M11: the built-in workflows crew serves are the engine's presets, read once at boot (a
  // test double without the method serves none).
  if (typeof (adapter as Partial<CoreAdapter>).loadBuiltinCatalog === 'function') {
    await adapter.loadBuiltinCatalog((m) => app.log.warn(m));
  }
  if (options?.skills?.disabled !== true) {
    const source = options?.skills?.source;
    const skillsRoot = resolveSkillsRoot();
    assertSkillsRootFenced(skillsRoot, { stateHome: crewStateHome() });
    // crew#935: a built-in preset registers no def, so its skills join the core set here — but only
    // the ones the catalog HOLDS (they cannot be disabled out from under the preset). One the catalog
    // lacks is not made a publish blocker: an older garden still publishes for every other workflow,
    // and a run of that preset fails at admission naming the skill (codex r5 on #938).
    const presetRefs = await builtinPresetSkillRefs(adapter, (m) => app.log.warn(m));
    const store: { current?: SkillsStore } = {};
    skillsStore = new SkillsStore({
      root: skillsRoot,
      registeredSkillRefs: () => {
        // Runtime defs' refs are required; the built-in presets' (served in listWorkflows since
        // X-MIG M11) are core only when the catalog holds them — `coreSkillRefs` below.
        const refs = registeredSkillRefs(
          typeof adapter.listRuntimeWorkflows === 'function' ? adapter.listRuntimeWorkflows() : adapter.listWorkflows(),
        );
        let held: ReadonlySet<string> = new Set();
        try {
          held = new Set(Object.keys(store.current?.manifest().skills ?? {}));
        } catch {
          // an unreadable manifest holds nothing: the presets' refs are then simply not core
        }
        return coreSkillRefs(refs, presetRefs, held);
      },
      provisionVenv: options?.skills?.provisionVenv ?? uvSyncBaseline,
      ...(source !== undefined ? { source } : {}),
      warn: (m) => app.log.warn(m),
    });
    store.current = skillsStore;
    skillsRuntime = new SkillsRuntime({
      store: skillsStore,
      log: (m) => app.log.warn(m),
    });
    // The base skill setting (crew#554 / wicked-core#468) is applied BEFORE the ladder runs, so
    // `apply`'s outcome re-judges it against whatever generation it exports: `WICKED_BASE_SKILL_REF`
    // is ALWAYS exported while the setting is on (`'require'` is the only policy — the engine refuses
    // at intake when the generation it is handed lacks the skill) and deleted when `baseSkillRef` is
    // `''` — the engine reads it at intake, per launch. Re-applied by PUT /settings
    // and by every publish / refresh (skills/runtime.ts).
    skillsRuntime.configureBaseSkill(bootSettings);
    // crew#874: an installed garden that moved past the baseline, over a catalog with no operator
    // change, is refreshed and published after `apply` — otherwise every run executes the older
    // garden and `skills.installed-ahead` says so. `WICKED_CREW_SKILLS_AUTO_REFRESH=0` turns it off.
    if (options?.skills?.background === true) {
      // crew#1145: off the critical path. The ladder is paced (its walks let the loop turn), the
      // daemon listens while it runs, and every launch waits for it (the launch gate below).
      skillsBoot = skillsRuntime.startBoot((health, ms) => {
        const gen = health.current === null ? '' : ` (generation ${health.current.gen})`;
        app.log.info(`[skills] boot ladder landed in ${ms}ms: ${health.state}${gen} — launches held while it ran proceed now`);
      }).finally(() => { skillsLanded = true; });
    } else {
      await skillsRuntime.apply();
      await skillsRuntime.autoRefreshOnBoot();
      // crew#1447: a published generation below the garden floor holds launches at the engine input.
      skillsRuntime.holdBelowGardenFloor();
    }
  }
  if (skillsBoot !== null) {
    const boot = skillsBoot;
    // Runtime-guarded like `setRosterProvider`: the integration suites' partial fake adapters lack it.
    if (typeof (adapter as { setLaunchGate?: unknown }).setLaunchGate === 'function') adapter.setLaunchGate(() => boot);
    // A close while the ladder runs waits for it: nothing may still write under the root afterwards.
    app.addHook('onClose', async () => {
      await boot;
    });
  }
  app.decorate('skillsBootSettled', () => skillsBoot ?? Promise.resolve());
  // Exclusive peers (codex on #846): `venv` is the provisioner path's time, `skills` the rest of
  // the seam (seed, validate, hash, stage, flip) — the stages sum, never double-count.
  // Skill usage (operator 2026-11-08): the engine's `skillUsed` / `skillsSnapshotHanded` frames rolled up per skill
  // and CLI beside the catalog (`daemon-skill-usage.json`), read by `GET /skills/usage`. Only with a skills seam:
  // its snapshots are where a script is credited to the skills whose files name it.
  const skillUsage =
    skillsStore !== undefined
      ? new SkillUsageRecorder({
          snapshotsDir: () => (skillsStore === undefined ? null : join(skillsStore.root, 'snapshots')),
          chatOf: (session) => askPaths.chatOf(session),
        })
      : undefined;
  if (skillUsage !== undefined) {
    app.addHook('onClose', async () => {
      skillUsage.flush();
    });
  }
  const skillsMs = bootClock.lap('skills');
  const venvMs = skillsStore?.venvStage().ms ?? 0;
  bootClock.set('skills', skillsMs - venvMs);
  bootClock.set('venv', venvMs);

  // The state-home PREFLIGHT (wicked-core#411 / crew#497; F-RC1-011, F-RC2-020): an entry under the
  // state home that core's fence registry cannot classify refuses EVERY worker launch — and until
  // now the daemon booted green over it, the refusal surfacing at each run's first worker as a
  // "triage judge errored" gate. Surveyed HERE, after the skills seam decided which snapshot the
  // engine is handed (the fence derives the state home from that path), through the engine's own
  // classification when the addon carries it and crew's registry copy otherwise; ONE error-level
  // line per entry (the pino tee lands it in `/diagnostics.recentErrors`, which showed nothing
  // before — F-RC2-027); reported live on `/diagnostics.stateHome` and `/health.warnings`; and
  // `POST /runs` answers 409 while it refuses launches. The daemon still SERVES — studio must load
  // and show the blocker — it refuses to launch.
  const stateHomeWatch = new StateHomeWatch({
    dbPath: typeof adapter.dbPath === 'string' && adapter.dbPath !== '' ? adapter.dbPath : null,
    snapshotPath: () => {
      const v = process.env[SKILLS_SNAPSHOT_ENGINE_ENV];
      // crew#1149: the `refused/skills.publishing` placeholder is no snapshot; survey from the db until the ladder lands.
      return v === undefined || v === '' || isPublishingPlaceholder(v) ? null : v;
    },
    engine: CoreAdapter.stateHomePreflighter(),
  });
  const surveyStateHome = async (): Promise<void> => {
    const stateHomeAtBoot = await stateHomeWatch.refresh();
    for (const finding of stateHomeAtBoot.findings) {
      app.log.error(`[state-home] ${finding.message}`);
    }
    if (stateHomeAtBoot.error !== null) {
      app.log.warn(`[state-home] the state-home preflight could not classify (${stateHomeAtBoot.source}): ${stateHomeAtBoot.error}`);
    }
  };
  await surveyStateHome();
  // crew#1145: a background ladder decides the snapshot later — survey again once it has.
  if (skillsBoot !== null) {
    void skillsBoot.then(surveyStateHome).catch((err: unknown) => {
      app.log.warn(`[state-home] the post-skills survey failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // The project seam (DES-PROJECT-001): the bus handle for post-commit event emission + the
  // /ws activity bridge, and the run→project index that tags outbound frames (§5.2). Hydrated
  // from the engine so a restarted daemon tags correctly from the first frame. Created BEFORE
  // the interactive seams below: their project-bound launches share the launch route's
  // post-commit half (index tag + membership.attached emit) via `fileRun`.
  const membershipIndex = new MembershipIndex();
  await membershipIndex.hydrate(adapter, (m) => app.log.warn(m));
  // Per-project crew-side settings (DES-MERGE-001 §7.1's `interactiveRoot`). ONE instance,
  // created here so the chat seam's docs-root resolution below and the routes (project PATCH +
  // interactive proxy) all read/write the same store — two instances over one file would let a
  // PATCH land in one while the other keeps serving the stale root. The default path follows the
  // bootstrap-configured state home (crew#353); the warn hook is the loud half of the migration
  // posture — an override root shadowing a default-root file must be SAID at boot, never silent.
  const projectSettings = new ProjectSettingsStore(undefined, (m) => app.log.warn(m));
  // crew#619: chats promoted to runs retain their transcripts until the run is terminal, even
  // across daemon restarts. The maps are populated from the audit trail below (non-terminal
  // `run.launched` entries that carry a `chatId`) and kept in sync by the event loop.
  const chatRetained = new Map<string, Set<string>>();
  const runToChat = new Map<string, string>();
  // ASK-C1/C2: the daemon's record of each chat's ask path (which run answers which chat, the PA,
  // the reviewer, the helpers) — written by the routes, read by the relay below. In-memory.
  const askPaths = new AskPathIndex();
  const chatTurns = new ChatTurnIndex();
  // Retry lineage (CREW-UX-3) + ad-hoc group attach (wicked-studio#27): both durable records
  // live in the trail's `run.launched` entries, so ONE exhaustive scan feeds both indexes —
  // boot stays at three full-file trail scans, not four (the crew#321 consolidation note).
  const retryIndex = new RetryIndex();
  const groupIndex = new GroupIndex();
  // Run launch time (home command-center run metrics): the third consumer of the `run.launched`
  // scan — the entry's `ts` is the durable launch instant `AgentSession.created_at` echoes.
  const runTimingIndex = new RunTimingIndex();
  try {
    const launchEntries = await audit.readAll({ action: 'run.launched' });
    retryIndex.hydrateFromLaunchEntries(launchEntries);
    groupIndex.hydrateFromLaunchEntries(launchEntries);
    runTimingIndex.hydrateFromLaunchEntries(launchEntries);
    // `ended_at` (crew#496 / studio#230): the `run.ended` entries this daemon wrote at terminal
    // frames — one more filtered scan, same try, same best-effort. Nothing is re-emitted at boot: a
    // run that terminalled with no entry (pre-field, or the crash window between the engine's
    // status write and the synchronous record below) stays undated.
    const endedEntries = await audit.readAll({ action: 'run.ended' });
    runTimingIndex.hydrateFromEndedEntries(endedEntries);
    // DES-CHAT-ARTIFACTS-001 §6.2 (A3): proposal-bound attempts that ended without landing.
    runTimingIndex.hydrateLandingFailed(await audit.readAll({ action: 'run.landing_failed' }));
    // crew#619: rebuild the chat↔run retention maps for runs that were still live when the
    // daemon was last stopped. The `run.launched` entries that carry `chatId` and are NOT in
    // `run.ended` represent runs whose transcripts must still be on disk.
    const endedRunIds = new Set(
      endedEntries.filter((e) => typeof e.runId === 'string').map((e) => e.runId as string),
    );
    for (const entry of launchEntries) {
      const chatId = (entry.detail as Record<string, unknown> | undefined)?.['chatId'];
      if (typeof entry.runId === 'string' && typeof chatId === 'string' && !endedRunIds.has(entry.runId)) {
        linkChatRun(chatId, entry.runId);
      }
    }
  } catch (err) {
    // crew#1442: a run launched before this boot then has an unknown source pick; one whose store entry is gone is
    // refused its source calls (fail closed) until a restart reads the trail.
    runTimingIndex.markLaunchHistoryUnreadable();
    app.log.warn(
      `[runs] launch-index hydrate failed (prior runs read as not-a-retry / ungrouped / undated, without their chat_id link, until restart): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  // wicked-studio#284: the watchdog's own frames, rebuilt from the trail this daemon (or a previous
  // one) wrote — so a run page reloaded after the run ended, or after a restart, still shows the
  // stall/escalation facts the live socket carried. Same posture as the indexes above: two more
  // filtered scans, best-effort, and NOTHING is re-emitted — hydrating fills a map, it never
  // broadcasts or re-arms a clock.
  const stallFrameIndex = new StallFrameIndex();
  try {
    stallFrameIndex.hydrateFromEntries([
      ...(await audit.readAll({ action: STALL_DETECTED_ACTION })),
      ...(await audit.readAll({ action: STALL_ESCALATED_ACTION })),
    ]);
  } catch (err) {
    app.log.warn(
      `[runs] stall-frame hydrate failed (stalls recorded before this boot stay off GET /runs/:id/events): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  // BC-15's compensating clause — "the engine benches it per run at the ballot threshold" — covers
  // an UNCLASSIFIED persistently-failing seat only from wicked-core-ts 0.7.27 (the 3D' arm, core
  // #523). The runtime pin still allows 0.7.26, where crew's deleted ledger has no engine
  // counterpart, so say it once at boot instead of letting such a seat look healthy forever.
  if (!engineBenchesUnclassifiedSeats()) {
    app.log.warn(
      '[roster] this engine (wicked-core-ts < 0.7.27) does not bench a seat whose ballots fail ' +
        'persistently WITHOUT a recognised reason, and crew keeps no bench of its own (BC-15): such ' +
        'a seat stays council-eligible until it authenticates or an operator disables it. ' +
        'Upgrade the engine to 0.7.27+ to get the per-run bench back.',
    );
  }
  // Onboarding runs launch inside the adapter (`_doOnboardingLaunch`), never through POST /runs — so
  // they had no `run.launched` entry and no `created_at` (crew#496). The adapter reports each one
  // here, after the engine accepted it, and the SAME recorder every launch route uses dates it.
  if (typeof (adapter as Partial<CoreAdapter>).setOnRunLaunched === 'function') {
    adapter.setOnRunLaunched((runId, detail) => {
      recordRunLaunched(audit, runTimingIndex, DAEMON_ACTOR, runId, detail);
    });
  }
  // Operator guidance (CREW-UX-7, DES-UX-002 §7.2): same durable pattern — hydrated from the
  // trail's `guidance.set` entries so notes survive a daemon restart.
  const guidanceIndex = new GuidanceIndex();
  await guidanceIndex.hydrate(audit, (m) => app.log.warn(m));
  // crew#661: the runs that launched while a seam was unarmed (`session.skill_gaps`), read back from
  // the trail. No seam arms unarmed since crew#935, so nothing new is recorded.
  const runSkillGaps = new RunSkillGapIndex();
  await runSkillGaps.hydrate(audit, (m) => app.log.warn(m));
  const skillHeld = (name: string): boolean => skillsRuntime?.holdsSkill(name) ?? false;
  // crew#1145: the draft / edit / chat seams ask once, for their arm line — answered from the
  // generation the ladder exported (no re-walk), after a background ladder has landed.
  const armSkillHeld = (name: string): boolean => skillsRuntime?.exportedHolds(name) ?? false;
  const armAfter = skillsBoot !== null ? { skillsSettled: skillsBoot } : {};
  // Delivered-PR record (CREW-UX-8, crew#321): same durable pattern — hydrated from the
  // trail's `run.delivered` entries so `session.delivery` survives a daemon restart.
  const deliveryIndex = new DeliveryIndex();
  await deliveryIndex.hydrate(audit, (m) => app.log.warn(m));
  // Freeze deliveries (idea 15): same durable pattern — the trail's `deliveries.frozen` /
  // `deliveries.unfrozen` entries, so a restart keeps the freeze on.
  const deliveryFreeze = new DeliveryFreeze();
  await deliveryFreeze.hydrate(audit, (m) => app.log.warn(m));
  // Wave 6 (F-7R2-014): the test sets `qe-author-tests` runs registered — same durable pattern,
  // hydrated from the trail's `testing.testset.registered` entries, fed at each terminal frame.
  const testSets = new TestSetIndex();
  await testSets.hydrate(audit, (m) => app.log.warn(m));
  // The background delivery-derivation cache (GET /runs p99): the ONLY place the git vacuity
  // probes run in the daemon — the run DTOs read this cache (degrading to the stat-only
  // stranded/none label on a miss) and never spawn git on the request path. ONE probes object,
  // passed to the routes below too, so the campaigns rollup rides the same TTL memo the sweeper
  // keeps warm. Swept every 30s (WORKTREE_CLEAN_TTL_MS) through a ≤3-wide pool; warmed once per
  // run at its terminal frame (the CoreEvent subscription below). The sweep is ON in the daemon
  // and OFF under a test runner — the seat-health-probe posture: a test-built server must never
  // background-spawn git unless it opts in.
  const vacuityProbes: VacuityProbes = {
    worktreeExists: (p) => existsSync(p),
    worktreeIsClean: gitWorktreeIsClean(),
    runBranchIsEmpty: gitRunBranchIsEmpty(
      async (repoRef) => (await adapter.listRepos()).find((r) => r.id === repoRef)?.root_path,
    ),
  };
  // Def-awareness (crew#481 / D-14): ONE predicate — `runCanDeliver` over the run's resolved def —
  // shared by this cache (GET /runs, GET /runs/:id, the resume 409) and the campaigns rollup below,
  // so a completed capture-learnings/onboarding run reads `delivery: 'none'` on every surface. A
  // read-time derivation over the run record + the registry: existing records flip at their next
  // read, nothing is written, the `run.delivered` trail is untouched.
  const canDeliver = canDeliverResolver(() => adapter.listWorkflows(), (m) => app.log.warn(m));
  const deliveryCache = new DeliveryDerivationCache({
    listViews: () => adapter.sessionsDetail(),
    viewOf: (id) => adapter.runView(id),
    probes: vacuityProbes,
    isDelivered: (runId) => deliveryIndex.isDelivered(runId),
    canDeliver,
    log: (m) => app.log.warn(m),
    // Non-probe derivation throws are defects — error level, so the diagnostics ring sees them.
    logError: (m) => app.log.error(m),
  });
  const deliveryCacheArmed =
    options?.deliveryCache?.enabled ??
    !(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test');
  if (deliveryCacheArmed) {
    deliveryCache.start(options?.deliveryCache?.sweepIntervalMs);
  }
  // Stopped unconditionally: even with the sweep unarmed, the terminal-frame warm can leave a
  // failed derivation's retry timer pending, and a closed daemon must never re-derive into the
  // void (a torn-down test server's adapter included).
  app.addHook('onClose', async () => {
    deliveryCache.stop();
  });
  // The one post-terminal `workOutput` read that resolves a run's delivered PR URL into the
  // durable record (audit entry) + the index the run DTOs echo. Best-effort by construction:
  // a failure here must never fail the run. Triggered on `sessionCompleted` OR
  // `sessionFailed` — a def-carried deliver phase need not be the last phase, so a successful
  // deliver can precede a later failure; the failed-deliver case is a cheap no-op (a rejected
  // unit has no stored work_output — deny-dominates writes none past a deny — and the resolver's
  // status guard skips the read entirely). The resolver (crew#851) shares ONE read per run between
  // this frame and a `GET /runs(/:id)` that lands between the engine's `completed` flip and the
  // record — the routes await it for such a view, so the wire never serves `completed` +
  // `delivery: 'stranded'` for a run whose deliver unit already carries the PR URL.
  const deliveryResolver = new DeliveryResolver({
    viewOf: (id) => adapter.runView(id),
    workOutput: (unitId) => adapter.workOutput(unitId),
    isDelivered: (runId) => deliveryIndex.isDelivered(runId),
    // The durable record first, then the read-side index — the same write order as
    // `guidance.set`, so the index can only LAG a crash (rehydrated at next boot), never
    // hold a record the trail does not.
    // CS11: the trail and the index get the same `commit` ({@link recordDelivery}, tested as is).
    record: (runId, record) => recordDelivery(audit, deliveryIndex, DAEMON_ACTOR, runId, record),
    // CS11 (DES-CATALOG-002 rev 8): record the delivered HEAD SHA from now on, over the registered
    // repo root (the same `listRepos()` resolver this file uses for repo roots) + the engine's
    // `run_branch` (else `wicked/<id>`). The body lives in `delivery-index.ts` ({@link
    // deliveredCommitFor}) so tests exercise the production code, not a copy (cs11-b review
    // P1/P2): it records NO commit when a later phase ran after the deliver unit (the pushed tip
    // may have moved) and when the SHA cannot be read — the join then keeps the run (fail-closed).
    // (crew#2008) "nothing ran after Deliver" needs the unit status AND the engine's run log to agree.
    deliveredCommit: (view) =>
      deliveredCommitFor(
        view,
        async (repoRef) => (await adapter.listRepos()).find((r) => r.id === repoRef)?.root_path,
        undefined,
        typeof adapter.runEvents === 'function' ? (runId) => adapter.runEvents(runId) : undefined,
      ),
    log: (m) => app.log.warn(m),
  });
  const resolveRunDelivery = (runId: string): Promise<void> => deliveryResolver.resolve(runId);
  // crew#720 (operator ruling 2026-10-10): every delivery leaves a zip of the run's final codebase,
  // whatever the outcome. Taken when the deliver unit's output lands (delivered, push refused,
  // credentials missing, wrong account) and again at the run's terminal frame (a lift conflict, a
  // run that failed after building, a cancel) — BEFORE the delivered-worktree sweep. A cancelled
  // run archives from the reap's outcome: the run branch until worktreeRetained names the kept tree.
  // An unchanged tree rewrites nothing. Best-effort: never awaited by the frame, never a run failure.
  const codebaseArchives = new CodebaseArchiveStore(options?.codebaseArchiveRoot, (m) => app.log.info(m));
  const retainedTrees = new Map<string, string>();
  const cancelledRuns = new Set<string>();
  /** `<run>\0<ord>` of deliver-script units dispatched and not yet captured (crew#720). */
  const deliverDispatches = new Set<string>();
  /** Runs this daemon has seen a dispatch frame for (crew#720; the boot-redrive fallback). */
  const observedRuns = new Set<string>();
  const archiveRunCodebase = async (runId: string, trigger: 'deliver' | 'run_end', view?: SessionView, cancelled = false): Promise<void> => {
    try {
      const v = view ?? (await adapter.runView(runId));
      if (v === undefined || v.session.repo_ref == null) return;
      const repoRoot = (await adapter.listRepos()).find((r) => r.id === v.session.repo_ref)?.root_path ?? null;
      const before = codebaseArchives.get(runId);
      // Read the retained mark in the same tick as enqueueing: a pending cancel chain must never
      // enqueue a branch archive after the retained-worktree refresh (crew#1508).
      const workdir = cancelled ? retainedTrees.get(runId) ?? null : v.session.workdir;
      const rec = await codebaseArchives.archive(runId, { workdir, repoRoot }, trigger);
      if (rec !== null && rec !== before) audit.record('run.codebase_archived', DAEMON_ACTOR, { runId, detail: { ...rec } });
    } catch (err) {
      app.log.warn(`[runs] codebase archive for ${runId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  // Crew reaches a bus only through the engine that holds it (wicked-core#631, core/bus.ts): a seam
  // with no bus db of its own reads and writes the one this adapter handed its engine.
  const engineBusDb = typeof adapter.busDbPath === 'string' ? adapter.busDbPath : undefined;
  const busOf = (dbPath: string | undefined): { dbPath?: string } => {
    const bus = dbPath ?? engineBusDb;
    return bus !== undefined ? { dbPath: bus } : {};
  };
  const announceShared = (frame: SharedChangedFrame): void => broadcast(frame as unknown as CoreEvent);
  audit.onRecord((entry) => { const frame = sharedChangeOfAudit(entry); if (frame !== null) announceShared(frame); });
  const plainProjectBus =
    options?.projectEvents?.disabled === true
      ? null
      : await startProjectBus({
          ...busOf(options?.projectEvents?.dbPath),
          ...(options?.projectEvents?.pollIntervalMs !== undefined
            ? { pollIntervalMs: options.projectEvents.pollIntervalMs }
            : {}),
          log: (m) => app.log.warn(m),
          logError: (m) => app.log.error(m),
        });
  // A teammate's open page hears of project and membership changes (shared-changes.ts).
  const projectBus = plainProjectBus === null ? null : announcingProjectBus(plainProjectBus, announceShared);
  if (projectBus !== null) {
    app.log.info('project bus seam armed (wicked.crew.project.* + /ws activity bridge)');
    app.addHook('onClose', async () => {
      await projectBus.stop();
    });
  }

  // The four interactive answering seams' handles, declared BEFORE the /ws relay below because
  // the relay's `doc.retired` hook — and the governed delete route — sweep the seams' handoff
  // ledgers through `dropDocLedgerRows`, which prefers each seam's LIVE ledger instance (a
  // file-level rewrite behind a live instance's back would be undone by that instance's next
  // whole-map persist). The sources are read AT SWEEP TIME, so a seam that arms after the relay
  // is still preferred over its file once armed; the seams themselves arm further down.
  let draftSub: Awaited<ReturnType<typeof startInteractiveDraftSubscriber>> = null;
  let editSub: Awaited<ReturnType<typeof startInteractiveEditSubscriber>> = null;
  let themeSub: Awaited<ReturnType<typeof startInteractiveThemeSubscriber>> = null;
  let reviewSub: Awaited<ReturnType<typeof startInteractiveReviewSubscriber>> = null;
  let chatSub: Awaited<ReturnType<typeof startInteractiveChatSubscriber>> = null;

  /** The crew-side half of deleting an interactive doc (crew#338): drop the doc's replay-dedup
   *  rows from all four handoff ledgers — the draft leg keys by DOCUMENT ID ("one first draft
   *  per document lifetime"), so a row that outlives its doc claims the name forever and a
   *  same-named successor never gets its first draft. Armed seams are swept through their live
   *  instances; un-armed seams through their ledger FILES (options override, else the same
   *  crewStateHome() default each seam resolves — under `--db` the sweep must follow the
   *  override, crew#353/#398). Never throws — the report says what happened. */
  const crewStateDir = crewStateHome();
  // F-046: the create-time doc → subject-repo bindings, shared by the proxy (records) and the
  // draft seam (read). The store keeps NO file of its own — each binding is a
  // `crew-grounding.json` sidecar beside the doc's `versions.json` under the project's docs root
  // (doc-grounding.ts says why not the state home: core's fence refuses unregistered entries).
  const docGrounding = new DocGroundingStore();
  // DES-CHAT-ARTIFACTS-001 §5.2 (A3): the durable binding of every chat-made document, under the registered `chats`
  // state-home entry (core's fence refuses a new top-level entry, and no worker reads the state home).
  const docBindings = new DocBindingStore(join(crewStateDir, 'chats', 'doc-bindings'));
  // A6 / PLAN G12: per run, what crew checked on the file it announced (floor, page count, the writer's notes), under the
  // same registered `chats` entry; the checks read serves it by the version interactive records each run on.
  const docLandings = new LandingRecordStore(join(crewStateDir, 'chats', 'doc-landings'));
  // G12: the floor prints the document with the operator's own renderer, else crew's provisioned Chromium when made.
  const floorChrome = (): string | null => (process.env['WICKED_CHROME'] ?? '').trim() || managedChromium(conformanceRuntimeRoot());
  // G12: the run's own engine `draft_render` record (its latest unit of that step, read fresh: the floor runs as the run
  // ends), which the floor reuses when it measured these exact bytes with the floor's own print profile.
  const floorEngineRender = async (runId: string): Promise<Record<string, unknown> | null> =>
    latestDraftRender((await adapter.runView(runId))?.units);
  const draftFloorIo = { chrome: floorChrome, engineRender: floorEngineRender };
  // (crew#2366, #2367) Jobs that waited for a decision over the restart and whose document can no longer be saved. Continuing
  // one is refused with the reason, before the engine sees the answer; a person can still reject or stop it.
  const unsavedHolds = new Set<string>();
  // The same for a job started inside the document editor. It has no binding, only its open handoff row; what it needs to
  // save its result was in memory, so no job whose row was open at this start can save it.
  const openHandoffs = new Set<string>();
  let heldRunsChecked = (): void => {};
  const heldRunCheck = new Promise<void>((resolve) => { heldRunsChecked = resolve; });
  if (typeof (adapter as { setHeldRunCheck?: unknown }).setHeldRunCheck === 'function') {
    adapter.setHeldRunCheck(async (runId) => {
      if (!docBindings.isBound(runId)) {
        // Only a waiting job is refused: the start sweep still resumes one that was working.
        return openHandoffs.has(runId) && (await adapter.runView(runId))?.session.status === 'awaiting_human'
          ? 'Crew was restarted before this job finished, and it can no longer save its result. Stop the job, then ask for the work again.'
          : null;
      }
      await heldRunCheck; // an answer that arrives while the start still checks this job waits for the result
      return unsavedHolds.has(runId)
        ? 'Crew was restarted while this job waited, and it can no longer save this document. Stop the job. Then choose Try again if it is offered, or ask again.'
        : null;
    });
  }
  /**
   * A3 (§6.2): a proposal-bound attempt's outcome was recorded. A failure is said on the run (`run.landing_failed`, the
   * DTO's `landing_failed` and a `landingFailed` frame), releases the chat and the document (their busy checks read the
   * recorded outcome), and appends the retry proposal: Try again fills the same document.
   */
  const onBoundOutcome = (ref: string, runId: string, outcome: BoundOutcome): void => {
    unsavedHolds.delete(runId);
    const hit = docBindings.attemptOf(runId);
    if (outcome.kind === 'landed') {
      audit.record('chat.proposal.landed', DAEMON_ACTOR, { runId, detail: { artifactRef: ref, version: outcome.version } });
      return;
    }
    // Idempotent halves (a boot republishes a failure a crash cut short): the run's record once, the retry card once.
    if (runTimingIndex.landingFailedOf(runId) === undefined) {
      const ts = audit.record('run.landing_failed', DAEMON_ACTOR, { runId, detail: { artifactRef: ref, reason: outcome.reason } });
      runTimingIndex.setLandingFailed(runId, outcome.reason, ts > 0 ? ts : Date.now());
    }
    broadcast({ type: 'landingFailed', session: runId, artifact_ref: ref, reason: outcome.reason });
    if (hit === null || chatProposals === null) return;
    // A5: a refine's retry card goes to the chat the refine was accepted in.
    const chatOf = hit.attempt.chatId !== undefined ? { chatId: hit.attempt.chatId, chatInstance: hit.attempt.chatInstance ?? null } : hit.binding;
    const chatNow = chatHistory.idOfInstance(chatOf.chatId, chatOf.chatInstance);
    if (chatNow === null) {
      app.log.warn(`[proposals] run ${runId} failed, and the chat it was made from is gone — no retry card`);
      docBindings.markPublished(ref, runId);
      return;
    }
    void chatProposals
      .appendRetry(chatNow, hit.attempt.pid, runId, ref, outcome.reason, chatOf.chatInstance)
      .then((pid) => {
        if (pid !== null) docBindings.setRetry(ref, runId, pid);
        docBindings.markPublished(ref, runId);
      })
      .catch((err: unknown) => app.log.warn(`[proposals] no retry card for run ${runId} (published again at the next start): ${err instanceof Error ? err.message : String(err)}`));
  };
  /**
   * A3: a bound document's `doc.created` (normal or late) never launches anything: only a person's Go (or Go again)
   * starts a run, under the proposal's and the chat's locks and busy checks. The trigger only settles an `accepting`
   * proposal whose run Go already started (a lost response), as the boot reconcile does.
   */
  const onBoundDocCreated = async (ref: string): Promise<void> => {
    const b = docBindings.get(ref);
    if (b === null || chatProposals === null) return;
    const chatNow = chatHistory.idOfInstance(b.chatId, b.chatInstance);
    if (chatNow === null) return;
    for (const a of b.attempts.filter((x) => x.outcome === undefined)) await chatProposals.settleAccepting(chatNow, a.pid);
  };
  /** The three seams' ledgers, read AT USE TIME (a seam that armed after this closure was built is
   *  still preferred over its file) — shared by the doc-delete sweep and the doc↔run index. */
  const docLedgerSources = (): DocLedgerSource[] => [
    {
      name: 'draft',
      ledger: draftSub?.ledger,
      path:
        options?.interactiveDraftEvents?.ledgerPath ??
        join(crewStateDir, 'interactive-draft-ledger.json'),
    },
    {
      name: 'edit',
      ledger: editSub?.ledger,
      path:
        options?.interactiveEditEvents?.ledgerPath ??
        join(crewStateDir, 'interactive-edit-ledger.json'),
    },
    {
      name: 'chat',
      ledger: chatSub?.ledger,
      path:
        options?.interactiveChatEvents?.ledgerPath ??
        join(crewStateDir, 'interactive-chat-ledger.json'),
    },
  ];
  // Read here, before any seam can launch: every open row is from before this start.
  for (const { path } of docLedgerSources()) {
    for (const [, row] of new InteractiveHandoffLedger(path).rows()) {
      if (row.emittedAt === undefined && row.failedAt === undefined) openHandoffs.add(row.runId);
    }
  }
  /** Where the interactive-review seam records every document's reviews (EP-C2): under the edit
   *  seam's handoff root, so no new state-home entry exists. */
  const docReviewsDir = (): string =>
    reviewSub?.reviewsDir ?? join(options?.interactiveEditEvents?.editDir ?? join(crewStateDir, 'interactive-edits'), REVIEWS_DIRNAME);
  const dropDocLedgerRows = (documentId: string, projectId?: string): DocLedgerSweep => {
    // EP-C2: a review row names its project, so the same-named document of ANOTHER project keeps its rows.
    const sweep = sweepDocLedgers(
      documentId,
      docLedgerSources(),
      // crew#809: a draft row names its project too.
      (key) => isAnotherProjectsReviewKey(key, documentId, projectId) || isAnotherProjectsDraftKey(key, documentId, projectId),
    );
    // EP-C2: the document's recorded reviews go with it — a later document of the same name must
    // not inherit them (the same ghost the ledger rows would be). Its own project's only: the
    // review store is partitioned per project, like the docs roots.
    try {
      removeDocReviews(docReviewsDir(), documentId, projectId);
      return sweep;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { ...sweep, ok: false, errors: [...(sweep.errors ?? []), { ledger: 'reviews', error }] };
    }
  };
  // Wave 6 (F-4R2-006 root fix): the document ↔ run binding as a direct read off the SAME four
  // ledgers — `AgentSession.document_id` on the run DTO and `GET /runs?doc=`.
  const docRuns = new DocRunIndex(docLedgerSources, { log: (m) => app.log.warn(m) });

  // The interactive relay seam (DES-MERGE-001 §5.4/§6.1, slice 3): every wicked.interactive.**
  // bus event becomes an `interactiveEvent` frame on the SAME /ws socket the studio already
  // holds, and POST /projects/:id/interactive-events puts a whitelisted UI event back on the bus.
  // Default ON — the merged skin needs it to render a generating doc — with the seam's usual
  // posture: a machine without wicked-bus gets a logged null and boots anyway.
  const interactiveRelay =
    options?.interactiveWsRelay?.disabled === true
      ? null
      : await startInteractiveWsRelay({
          ...busOf(options?.interactiveWsRelay?.dbPath),
          ...(options?.interactiveWsRelay?.pollIntervalMs !== undefined
            ? { pollIntervalMs: options.interactiveWsRelay.pollIntervalMs }
            : {}),
          log: (m) => app.log.warn(m),
          logError: (m) => app.log.error(m),
          // crew#338 — a retirement that bypassed the governed DELETE route (direct bridge call,
          // another tool) still drops the doc's ledger rows. Idempotent, so overlapping with the
          // route's own synchronous sweep is harmless.
          onDocRetired: (documentId, projectId) => {
            const sweep = dropDocLedgerRows(documentId, projectId);
            if (sweep.removed_keys.length > 0) {
              app.log.info(
                `[interactive] doc.retired(${documentId}): dropped handoff-ledger row(s) ${sweep.removed_keys.join(', ')}`,
              );
            }
            if (!sweep.ok) {
              app.log.warn(
                `[interactive] doc.retired(${documentId}): ledger sweep failed for ${(sweep.errors ?? [])
                  .map((e) => `${e.ledger} (${e.error})`)
                  .join(', ')} — stale rows may shadow the name; DELETE the doc via the API to retry`,
              );
            }
          },
        });
  if (interactiveRelay !== null) {
    app.log.info('interactive /ws relay armed (filter wicked.interactive.** → interactiveEvent)');
    app.addHook('onClose', async () => {
      await interactiveRelay.stop();
    });
  }

  // The team relay (DES-TEAMING-002 §4.5): every team row the engine publishes becomes a
  // `teamEvent` frame on the same /ws socket, tagged with the run's project. Only where the engine
  // has a bus: no bus, no team rows.
  const teamBusDb = engineBusDb;
  const teamRelay =
    options?.teamWsRelay?.disabled === true || teamBusDb === undefined
      ? null
      : await startTeamWsRelay({
          dbPath: teamBusDb,
          projectOf: (runId) => membershipIndex.projectOf(runId),
          // Standing orders (behaviour 10) read the same team rows: a finding can wake the operator.
          // ASK-C2: the ask relay reads them too (path.started → the PA; step.completed → the
          // reply's text source).
          broadcast: (frame) => {
            broadcast(frame);
            void standingOrderEvaluator?.onTeamFrame(frame);
            askRelay.onTeamRow((frame as unknown as { event?: BusEvent }).event);
          },
          ...(options?.teamWsRelay?.pollIntervalMs !== undefined
            ? { pollIntervalMs: options.teamWsRelay.pollIntervalMs }
            : {}),
          log: (m) => app.log.warn(m),
        });
  if (teamRelay !== null) {
    app.log.info('team /ws relay armed (team rows → teamEvent)');
    app.addHook('onClose', async () => {
      await teamRelay.stop();
    });
  }

  // The watch registry (DES-TRIGGER-REGISTRY-001, TR-W5a). Advisory by construction: it is handed
  // no gate, reassign or policy dependency (tests/watch-no-authority.test.ts). It arms in the
  // background (the boot replay re-reads each live run's events); until then, and without a bus,
  // `GET /watch/health` says why it is not watching.
  if (options?.watch?.disabled !== true) {
    const registry = new WatchRegistry({
      dbPath: engineBusDb,
      ...(options?.watch?.entriesDir !== undefined ? { entriesDir: options.watch.entriesDir } : {}),
      settings: async () => (await adapter.getSettings()).watch,
      projectOf: (runId) => membershipIndex.projectOf(runId),
      liveRuns: async () =>
        (await adapter.sessionsDetail())
          .filter((v) => !['completed', 'cancelled', 'failed'].includes(v.session.status))
          .map((v) => v.session.id),
      runEvents: (runId) => adapter.runEvents(runId),
      // TR-W6 `warned_rule`: the fired rule ids are classified against the daemon's own steering
      // store (effect: warn), read on a cadence by the registry — never per frame.
      rules: () => adapter.listConformanceRules(),
      // WT-W4 discovery: the project view the two discovery entries count over (the run's plan rows on
      // the bus, the recorder's seal, the ledger's attributed test verdict), read per project on a
      // cadence with a deadline — never per frame. Proposals go to the review queue below; nothing lands.
      discovery: makeDiscoverySource({
        dbPath: engineBusDb,
        runsOf: (projectId) => membershipIndex.runsOf(projectId),
        sessions: () => adapter.sessionsDetail(),
        runEvents: (runId) => adapter.runEvents(runId),
        workOutput: (unitId) => adapter.workOutput(unitId),
        repos: () => adapter.listRepos(),
      }),
      broadcast: (frame) => broadcast(frame),
      auditEmitFailed: (detail) => {
        audit.record('watch.emit.failed', { id: 'watch-registry', kind: 'system', trust: 'admin' }, { detail });
      },
      // A proposal row goes to the existing review queue, never self-applied (§4.11). The check
      // names the queue item in `facts.proposal` ({kind_type, payload, facets?}).
      submitProposal: async (finding) => {
        const proposal = finding.facts['proposal'] as
          | { kind_type?: unknown; payload?: unknown; facets?: unknown }
          | undefined;
        if (typeof proposal?.kind_type !== 'string' || typeof proposal.payload !== 'object' || proposal.payload === null) {
          throw new Error('a proposal row must carry facts.proposal {kind_type, payload}');
        }
        await callEstateTool('proposal.submit', {
          kind_type: proposal.kind_type,
          payload: { ...(proposal.payload as Record<string, unknown>), source: `watch:${finding.watch_id}` },
          facets: typeof proposal.facets === 'object' && proposal.facets !== null ? proposal.facets : {},
        });
      },
      log: (m) => app.log.warn(m),
      ...(options?.watch?.pollIntervalMs !== undefined ? { pollIntervalMs: options.watch.pollIntervalMs } : {}),
      ...(options?.watch?.flushMs !== undefined ? { flushMs: options.watch.flushMs } : {}),
      ...(options?.watch?.tickMs !== undefined ? { tickMs: options.watch.tickMs } : {}),
    });
    watchRegistry = registry;
    const arming = registry
      .arm()
      .then(() => {
        if (registry.armed) app.log.info('watch registry armed (watch rows → watchEvent)');
      })
      .catch((err) => app.log.warn(`[watch] arm failed: ${String(err)}`));
    app.addHook('onClose', async () => {
      await arming;
      await registry.stop();
    });
  }
  registerWatchRoutes(app, {
    registry: () => watchRegistry,
    audit,
    // crew#828: the run's own status (and, once it has ended, its recorded event count).
    runFacts: async (runId) => {
      const view = await adapter.runView(runId);
      if (view === undefined) return null;
      const ended = ['completed', 'failed', 'cancelled'].includes(String(view.session.status));
      if (!ended) return { ended, events: null };
      const events = await adapter.runEvents(runId).catch(() => null);
      return { ended, events: events === null ? null : events.length };
    },
    hiddenFrom: (req, record) => frameHiddenFrom(chatRunPrivacy, record, (req.actor ?? LOCAL_ACTOR).id),
  });

  /** The post-commit half of a project-FILED launch, shared with the launch route (§2.2/§4):
   *  the engine already attached the crew.run membership atomically with the launch — here we
   *  tag future /ws frames and announce the attach on the project bus. */
  const fileRun = (runId: string, projectId: string): void => {
    membershipIndex.set(runId, projectId);
    projectBus?.emit(
      MEMBERSHIP_ATTACHED,
      // A daemon-internal launcher (the interactive-edit/draft subscribers),
      // not an HTTP caller — the id is set server-side, so it stays honest
      // under the task #88 rule that event actors are never caller-supplied.
      { project_id: projectId, member: { kind: 'crew.run', ref: runId }, actor: 'interactive' },
      membershipAttachedKey(projectId, 'crew.run', runId, Date.now()),
    );
  };

  // crew#552: a completed onboarding run chains capture-learnings for its repo (one at a time).
  const onboardingCapture = new OnboardingCaptureChain({
    adapter,
    runTimingIndex,
    audit,
    projectOf: (runId) => membershipIndex.projectOf(runId),
    projectAutoCapture: (projectId) => projectSettings.get(projectId).autoCapture ?? undefined,
    fileRun: (runId, projectId) => {
      membershipIndex.set(runId, projectId);
      projectBus?.emit(
        MEMBERSHIP_ATTACHED,
        { project_id: projectId, member: { kind: 'crew.run', ref: runId }, actor: 'onboarding' },
        membershipAttachedKey(projectId, 'crew.run', runId, Date.now()),
      );
    },
    broadcast: (frame) => broadcast(frame),
    log: (m) => app.log.info(m),
  });

  // DES-learn-workflow §5: the learn schedule — a durable record per learned topic plus a minute
  // tick that indexes merged knowledge and launches at most one due `learn` refresh at a time.
  const learnSchedules = new LearnScheduleStore();
  registerLearnRoutes(app, { store: learnSchedules, adapter, audit });

  // program DES-LEARN §3.3: the orchestrator's personality — the person's and per-project overrides, one
  // `daemon-persona.json`; its voice block rides every chat's scope statement (personaVoice below).
  const personas = new PersonaStore({ log: (m) => app.log.warn(m) });
  registerPersonaRoutes(app, { store: personas, adapter, audit });
  // DES-LEARN §4: the first run's facts (git identity, languages, nearby checkouts), read-only.
  registerSetupRoutes(app, { adapter });
  const learnScheduler = new LearnScheduler({
    store: learnSchedules,
    adapter,
    audit,
    runTimingIndex,
    newWorkSeats: readNewWorkSeats,
    fileRun: (runId, projectId) => {
      membershipIndex.set(runId, projectId);
      projectBus?.emit(
        MEMBERSHIP_ATTACHED,
        { project_id: projectId, member: { kind: 'crew.run', ref: runId }, actor: 'learn-schedule' },
        membershipAttachedKey(projectId, 'crew.run', runId, Date.now()),
      );
    },
    broadcast: (frame) => broadcast(frame),
    log: (m) => app.log.info(m),
  });
  if (options?.learnSchedule?.enabled ?? !(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test')) {
    learnScheduler.start(options?.learnSchedule?.sweepIntervalMs);
  }
  app.addHook('onClose', async () => {
    learnScheduler.stop();
  });

  // DES-RUNS-REVIEW-001: the workflow schedules (any workflow on a cadence; the default entry reviews recent work
  // every 2 days) and the run review around its workflow. The def is data (`workflows/review-recent-work.json`),
  // registered with the engine here; the review service prepares each launch and folds each finished review.
  const insightsStore = new InsightsStore();
  // The run review folds runs as `GET /runs` serves them (launch time, delivery, project are the daemon's
  // joins, not the engine's record): bound once the routes are registered below.
  let decorateRun: ((view: SessionView) => SessionView) | null = null;
  // crew#1744: the daemon's one `git_url` reader (GET /repos, the repo search, the review's issue link).
  const repoOrigins = new RepoOrigins();
  // Owner-only plain-chat runs (api/chat-run-privacy.ts). `chatHistory` is built further down: read lazily.
  const chatRunPrivacy: ChatRunPrivacyDeps = { authMode: () => auth.mode, runTimingIndex, chatHistory: () => chatHistory };
  const reviewService = new ReviewService({
    store: insightsStore,
    adapter: {
      sessionsDetail: async () => {
        const views = await adapter.sessionsDetail();
        return decorateRun === null ? views : views.map((v) => (decorateRun as (view: SessionView) => SessionView)(v));
      },
      runEvents: (id) => adapter.runEvents(id),
      seatsForWorkflow: (id) => adapter.seatsForWorkflow(id),
      // crew#1744: the "open an issue" link needs the repo's remote: the same reader GET /repos uses.
      listRepos: () => repoOrigins.list(() => adapter.listRepos()),
    },
    reviewsDir: defaultReviewsDir(),
    // crew#1592: the review's seat comes from the seats new work may use (the strict reader: a bad setting refuses).
    newWorkSeats: readNewWorkSeats,
    estateTool: announcingEstate(callEstateTool, announceShared),
    log: (m) => app.log.warn(m),
    // Owner-only chat runs: a Recent Work review (it is a shared job) samples no chat-path run, whoever launches it.
    chatRunHidden: (runId, actorId) => plainChatRunHidden(chatRunPrivacy, runId, actorId),
  });
  if (typeof (adapter as Partial<CoreAdapter>).registerWorkflow === 'function') {
    try {
      await adapter.registerWorkflow(loadReviewWorkflow({ node: process.execPath, analyzeCli: ANALYZE_CLI, reviewsDir: defaultReviewsDir() }));
    } catch (err) {
      app.log.warn(`[review] could not register the '${REVIEW_WORKFLOW}' workflow — the run review is off: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Run learnings (src/learnings): every run proposes what it learned to the approve queue — template
  // learnings at its checkpoints, the rest distilled at its end by one cheap seat that did not build it.
  const LEARNINGS_ACTOR: Actor = { id: 'run-learnings', kind: 'system', trust: 'operator' };
  let workingDocsReady: (svc: WorkingDocService) => void = () => undefined;
  const workingDocsMade = new Promise<WorkingDocService>((resolve) => { workingDocsReady = resolve; });
  const runLearnings = new RunLearningsService({
    adapter: {
      // Owner-only chat runs: run learnings never see a private chat run (no title, steer, ruling or context text can reach a
      // distil run, a handoff or the approve queue), and startup recovery cannot re-end one. No owner is asked: a private run
      // is not learned from for anyone (an unknown or null owner fails closed the same way).
      sessionsDetail: async () => (await adapter.sessionsDetail()).filter((v) => !isPrivateChatRun(chatRunPrivacy, v.session.id)),
      runView: async (id) => (isPrivateChatRun(chatRunPrivacy, id) ? undefined : adapter.runView(id)),
      runEvents: async (id) => (isPrivateChatRun(chatRunPrivacy, id) ? null : adapter.runEvents(id)),
      seatsForWorkflow: (id) => adapter.seatsForWorkflow(id),
      launchRun: (input) => adapter.launchRun(input),
      // A distil run that stops at a gate is crew's to end, never the operator's: on the record as run-learnings.
      cancelRun: async (runId) => {
        const status = await adapter.cancelRun(runId);
        audit.record('run.cancelled', LEARNINGS_ACTOR, { runId, detail: { status, reason: 'a learnings distil stopped at a gate; crew files from its report' } });
        return status;
      },
    },
    submit: async (runId, agent, args) => {
      const id = await submitLearning(runId, agent, args);
      if (id !== null) announceShared({ type: 'sharedChanged', kind: 'proposal', run_id: runId });
      return id;
    },
    newWorkSeats: readNewWorkSeats,
    // (crew#1408) The person's Goal, Approach and Constraints from the run's context document, once it is made (further
    // down: the start-up recovery may ask first, and waits).
    personContext: async (runId) => (await workingDocsMade).personContextOf(runId),
    listProposals: async () => proposalRows(await callEstateTool('proposal.list', {})),
    listMemoryContents: async () => memoryContents(await callEstateTool('memory.list', {})),
    launched: (distillRunId, sourceRunId, projectId) => {
      try {
        recordRunLaunched(audit, runTimingIndex, LEARNINGS_ACTOR, distillRunId, {
          workflow: DISTILL_WORKFLOW,
          chainedFrom: sourceRunId,
          deliver: 'none',
          ...(projectId !== null ? { projectId } : {}),
        });
        if (projectId !== null) {
          membershipIndex.set(distillRunId, projectId);
          projectBus?.emit(
            MEMBERSHIP_ATTACHED,
            { project_id: projectId, member: { kind: 'crew.run', ref: distillRunId }, actor: 'run-learnings' },
            membershipAttachedKey(projectId, 'crew.run', distillRunId, Date.now()),
          );
        }
        broadcast({
          type: 'runChained',
          session: distillRunId,
          from: sourceRunId,
          workflow: DISTILL_WORKFLOW,
          ...(projectId !== null ? { project_id: projectId } : {}),
        } as unknown as CoreEvent);
      } catch (err) {
        app.log.warn(`[learnings] ${distillRunId} launched, but its bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    learningsDir: defaultLearningsDir(),
    // Read per use, so a saved runLearnings setting applies without a restart (crew#2013).
    mode: () => runLearningsMode(),
    log: (m) => app.log.info(m),
    newRunId: () => randomUUID(),
  });
  if (typeof (adapter as Partial<CoreAdapter>).registerWorkflow === 'function') {
    try {
      await adapter.registerWorkflow(loadDistillWorkflow());
    } catch (err) {
      app.log.warn(`[learnings] could not register the '${DISTILL_WORKFLOW}' workflow — the end-of-run distil cannot launch, so only checkpoint learnings are filed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // A run whose end was interrupted by a restart (its handoff written, its distil run finished while the daemon was
  // down, a submit that failed) is finished now, off the boot path.
  // crew#2225: not before the bind. Recovery reads the run's person-context document through the interactive bridge,
  // and a bridge asked for before `listen` has no `WICKED_CREW_API` to be given.
  afterListen(() => { void runLearnings.recover(); });
  // The in-flight check (src/inspect): a person asks "is this going well?" about a working step; one seat that is not
  // the step's own reads its record, read-only, bounded, and says so. It never touches the run it looks at.
  const INSPECT_ACTOR: Actor = { id: 'unit-inspect', kind: 'system', trust: 'operator' };
  const unitInspect = new InspectService({
    adapter: {
      runView: (id) => adapter.runView(id),
      runEvents: (id) => adapter.runEvents(id),
      seatsForWorkflow: (id) => adapter.seatsForWorkflow(id),
      launchRun: (input) => adapter.launchRun(input),
      cancelRun: (id) => adapter.cancelRun(id),
    },
    replyOf: async (checkRunId) => {
      const view = await adapter.runView(checkRunId);
      const unit = view?.units.find((u) => u.ord === 1) ?? view?.units[0];
      return view !== undefined && unit !== undefined ? adapter.workOutput(coreUnitId(checkRunId, unit)) : null;
    },
    dir: defaultInspectionsDir(),
    broadcast: (frame) => broadcast(frame as unknown as CoreEvent),
    launched: (checkRunId, sourceRunId) => {
      try {
        recordRunLaunched(audit, runTimingIndex, INSPECT_ACTOR, checkRunId, { workflow: INSPECT_WORKFLOW, chainedFrom: sourceRunId, deliver: 'none' });
      } catch (err) {
        app.log.warn(`[inspect] ${checkRunId} launched, but its bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    log: (m) => app.log.info(m),
    newId: () => randomUUID(),
  });
  if (typeof (adapter as Partial<CoreAdapter>).registerWorkflow === 'function') {
    try {
      await adapter.registerWorkflow(loadInspectWorkflow());
    } catch (err) {
      app.log.warn(`[inspect] could not register the '${INSPECT_WORKFLOW}' workflow — checks answer with crew's own reading: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // DES-CATALOG-002 §2.3: the hidden detect-shape turn (POST /workflows/catalog/detect). Without it, detection answers
  // from the words layer alone, never sure.
  if (typeof (adapter as Partial<CoreAdapter>).registerWorkflow === 'function') {
    try {
      await adapter.registerWorkflow(loadDetectWorkflow());
    } catch (err) {
      app.log.warn(`[detect] could not register the '${DETECT_WORKFLOW}' workflow — detection answers from the words alone: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // A check a restart interrupted is stopped and answered now, so it never runs on unwatched past its bound.
  void unitInspect.recover();
  registerInspectRoutes(app, { service: unitInspect, audit });
  // DES-DEFAULT-EVALS-001 §7: the default evals as a workflow (`workflows/run-evals.json`). Every launch is prepared
  // by the daemon, which runs the evals in-process (`runEvalsPrepare`, bound once the routes are registered below);
  // the Tool step only reads the report copy back.
  let runEvalsPrepare: ((input: LaunchRunInput) => Promise<void>) | null = null;
  await registerRunEvals(adapter, (m) => app.log.warn(m));
  const workflowSchedules = new ScheduleStore();
  const reviewProjects = (): string[] => workflowSchedules.get(DEFAULT_REVIEW_SCHEDULE_ID)?.projectIds ?? [];
  const launchScheduled: ScheduledLaunch = async (row, runId, trigger) => {
    const projectId = row.projectIds[0];
    const input: LaunchRunInput = {
      problem: row.problem ?? `Scheduled run of ${row.workflow}`,
      sessionId: runId,
      clisJson: '[]',
      workflow: row.workflow,
      ...(projectId !== undefined ? { projectId } : {}),
      // crew#1837: the person accepted reduced assurance for this schedule (a one-seat daemon): its review may be read
      // by a seat that ran the work, said in the brief and on the run, instead of being refused every time.
      ...(row.reducedAssurance ? { reducedAssurance: true } : {}),
    };
    const review = row.workflow === REVIEW_WORKFLOW;
    if (row.workflow === RUN_EVALS_WORKFLOW) {
      if (runEvalsPrepare === null) throw new Error('the default evals are not ready yet');
      await runEvalsPrepare(input);
    } else if (review) {
      const opts = { trigger, scheduleId: row.id, projectIds: row.projectIds };
      try {
        await reviewService.prepareLaunch(input, opts);
      } catch (err) {
        // (crew#1608) The attempt leaves a review record; the schedule's own back-off is unchanged.
        reviewService.prepareRefused(runId, opts, err instanceof Error ? err.message : String(err));
        throw err;
      }
    } else {
      input.clisJson = JSON.stringify(await adapter.seatsForWorkflow(row.workflow));
      if (row.repoRef !== null) input.repoRef = row.repoRef;
      // (crew#1884) A schedule has no one to ask: it takes stand-ins only on the consent a person already gave, the
      // `standInReview: 'always'` setting (its saved author's consent, wicked-core#1930 F6). Without it, today's launch.
      // A review (review-change included), the evals, a demo and a reduced schedule keep their own checks, by the
      // classifier POST /runs uses.
      if (row.reducedAssurance !== true && noStandInsKind(row.workflow) === null && typeof adapter.supportsStandIns === 'function' && adapter.supportsStandIns()) {
        const saved = await Promise.resolve().then(() => adapter.getSettings()).catch(() => undefined);
        const consent = consentFor(false, saved?.standInReview, `${SCHEDULE_ACTOR.id} (${SCHEDULE_ACTOR.kind})`, Date.now(), saved?.standInConsent);
        if (consent !== null) {
          input.standInAware = true;
          input.standIn = consent;
        }
      }
    }
    let launched: string;
    try {
      launched = await adapter.launchRun(input);
    } catch (err) {
      if (review) reviewService.launchRefused(runId, err instanceof Error ? err.message : String(err));
      throw err;
    }
    try {
      recordRunLaunched(audit, runTimingIndex, SCHEDULE_ACTOR, launched, {
        workflow: row.workflow,
        schedule: row.id,
        trigger,
        ...(input.repoRef !== undefined ? { repoRef: input.repoRef } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      if (projectId !== undefined) fileRun(launched, projectId);
    } catch (err) {
      app.log.warn(`[schedules] ${row.id} launched ${launched}, but its bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return launched;
  };
  const workflowScheduler = new WorkflowScheduler({
    store: workflowSchedules,
    sessionsDetail: () => adapter.sessionsDetail(),
    launch: launchScheduled,
    // crew#1578: a scheduled run that never got seats is its schedule's to end, on the run's own record.
    runViewFresh: (runId) => adapter.runView(runId),
    cancel: cancelOnItsRecord(
      (runId) => adapter.cancelRun(runId),
      (runId, detail) => audit.record('run.cancelled', SCHEDULE_ACTOR, { runId, detail }),
    ),
    onTick: [(status) => reviewService.reconcile(status)],
    // (crew#1656) An unattended refusal is told on the activity trail too, not only on its schedule row: one entry per
    // refused attempt, for every scheduled workflow (the review also keeps its failed review record, crew#1608).
    onScheduledRefusal: (row, reason) => {
      audit.record('schedule.launch_refused', SCHEDULE_ACTOR, {
        detail: { id: row.id, workflow: row.workflow, trigger: 'schedule', reason: reason.slice(0, 500) },
      });
    },
    log: (m) => app.log.info(m),
  });
  registerScheduleRoutes(app, {
    store: workflowSchedules,
    scheduler: workflowScheduler,
    knowsWorkflow: (id) => adapter.getWorkflow(id) !== null,
    lastReview: () => {
      const r = insightsStore.list()[0];
      return r === undefined ? null : { runId: r.runId, launchedAt: r.launchedAt, endedAt: r.endedAt, status: r.status };
    },
    audit,
  });
  registerStudioUsage(app, studioUsageCatalog(options?.studioRoot ?? defaultStudioRoot()), new StudioUsage(crewStateDir));
  registerInsightsRoutes(app, {
    store: insightsStore,
    service: reviewService,
    audit,
    // (DES-CATALOG-002 CS6) `POST /insights/facts`: the engine resolves the unit's token; crew reads which step it is.
    ...(CoreAdapter.estateScopeResolver() !== null
      ? {
          facts: {
            unitOf: factsUnitResolver((req) => {
              const resolve = CoreAdapter.estateScopeResolver();
              if (resolve === null) return Promise.reject(new Error('no resolver'));
              return resolve(req);
            }, () => adapter.sessionsDetail()),
            // The run-cost facts are a shared report: no chat-path run is counted in them.
            collect: (opts, nowMs) => reviewService.collect({ ...opts, excludeRun: (id) => plainChatRunHidden(chatRunPrivacy, id, undefined) }, nowMs),
          },
        }
      : {}),
  });
  if (options?.workflowSchedules?.enabled ?? !(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test')) {
    // Seeded (and so written to the state home) only by a daemon that runs the tick: a headless boot (the
    // endpoint-manifest collector, a test) never plants a schedule file in whatever state home it resolves.
    workflowSchedules.seedDefault(new Date());
    workflowScheduler.start(options?.workflowSchedules?.sweepIntervalMs);
  }
  app.addHook('onClose', async () => {
    workflowScheduler.stop();
  });

  /** The docs root a project's interactive docs live under — the SAME per-project resolution
   *  the project routes and the interactive proxy use (DES-MERGE-001 §7.1/§7.2; partitioned
   *  per project since crew#472, with an event that carries no `project_id` belonging to
   *  Unfiled). Shared by the edit seam (demo-kind gate) and the chat seam. The partition is containment-checked on
   *  REAL paths here exactly as the routes check it (crew#474 — one walk, `bridge-root.ts`):
   *  a symlinked `projects/<id>` throws `InteractivePartitionRefusedError` into the seam's
   *  handler (logged by its `onError`, the event unanswered — fail closed) instead of being
   *  followed into another project's docs; the seams only READ under a root the routes
   *  materialized, so a missing partition is returned as spelled and nothing is created. */
  const interactiveDocsRoot = (projectId: string | undefined): string =>
    resolveProjectInteractiveRoot(projectId, projectId !== undefined ? projectSettings.get(projectId) : null);

  // ── A STUB ENGINE NEVER ANSWERS ANOTHER PRODUCT'S TRAFFIC (crew#309) ────────────────────────
  //
  // The four seams below are ANSWERERS: each taps the bus (core/bus.ts) and replies
  // to wicked-interactive's events by LAUNCHING A GOVERNED RUN. Under `serve --stub` the engine is
  // `Core.spawnStub` — a `StubDispatcher` (every seat votes for the first roster option, no
  // subprocess) plus a `StubStepRunner` (fixed text, no CLI) — so such a run resolves every phase
  // Ok in under a millisecond and narrates the entire governed lifecycle onto interactive's
  // vocabulary: "Convening a 6-seat council…", "Council picked claude for outline…", "Gate
  // approved outline — moving on…", "Gate approved the draft…". Nothing ran. Nothing was written.
  // Two gate approvals were announced anyway.
  //
  // Worse than fabricating locally (until crew#679 moved the seams to in-memory taps): the durable
  // cursor was keyed by PLUGIN NAME
  // (`wicked-crew-interactive-draft`), so on the shared bus a stub daemon and the production
  // daemon are ONE consumer group — a frame claimed by the stub is a frame the real daemon never
  // sees. That is what wicked-crew#309 recorded: bus rows 242632–242643 carry a complete draft
  // narration ending in a gate approval, 52ms wide, whose run id
  // (3c106511-6340-4465-b029-30cb5b004416) appears in NO store, NO event log and NO audit trail on
  // the daemon the operator was watching — `GET /runs/:id` 404s on a run the bus says was
  // gate-approved. Both units were assigned the same first-roster seat (`claude`) within 1ms of
  // convening, which is the StubDispatcher's signature; the real runs 5 minutes later took ~95s to
  // vote and split their seats (`pi` for outline, `claude` for draft).
  //
  // So: refuse to arm, loudly. The deny is scoped to the ANSWERERS on purpose — the project seam
  // only relays, neither launches work nor
  // narrates governance, so neither can fabricate a verdict. Offline/deterministic runs are NOT
  // lost by this: every harness in `e2e/` already does the correct thing, keeping the REAL engine
  // (`stub: false`) and registering a scripted stub SEAT in the roster — which exercises planning,
  // dispatch, gates and the durable event log for real and simply pins what the worker returns.
  const stubEngine = adapter.stub === true;
  const refuseStubSeam = (seam: string): boolean => {
    if (!stubEngine) return false;
    app.log.warn(
      `${seam} subscription REFUSED: this daemon runs the deterministic stub engine (--stub), ` +
        `whose runs complete every phase instantly with no CLI and no artifact. Answering ` +
        `wicked-interactive on the bus would narrate a full governed lifecycle — gate approvals ` +
        `included — for work that never happened, and would take the frame away from the ` +
        `production daemon sharing this bus (crew#309). Run without --stub to answer, or keep the ` +
        `real engine and register a scripted stub SEAT for a deterministic run.`,
    );
    return true;
  };

  // Arm the opt-in interactive-draft answering seam (task #86 spike). Same posture as the QE
  // seam: failure to arm is LOUD but non-fatal — interactive's assist loop is the fallback
  // answerer, and this daemon must boot on a machine whose bus is broken. The handle is kept
  // (declared above, beside the ledger sweep): the chat seam below consults its in-flight docs
  // (CREW-UX-5 per-doc serialization).
  if (options?.interactiveDraftEvents?.enabled === true && !refuseStubSeam('interactive-draft')) {
    const o = options.interactiveDraftEvents;
    draftSub = await startInteractiveDraftSubscriber(adapter, {
      ...busOf(o.dbPath),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.ledgerPath !== undefined ? { ledgerPath: o.ledgerPath } : {}),
      ...(o.draftDir !== undefined ? { draftDir: o.draftDir } : {}),
      ...(o.clisJson !== undefined ? { clisJson: o.clisJson } : {}),
      // The roster WITH standing when no override is set (F-RECON-002/003).
      roster: rosterWithStanding,
      // The draft skill the preset runs (draft-skill.ts): asked once, for the arm log line (crew#935).
      skillHeld: armSkillHeld,
      ...armAfter,
      onRunFiled: fileRun,
      onRunLaunched: (runId, detail) => { recordRunLaunched(audit, runTimingIndex, DAEMON_ACTOR, runId, detail); },
      // F-046: the create-time grounding sidecar is read under the SAME per-project docs root the
      // proxy recorded it in.
      groundingStore: docGrounding,
      // DES-CHAT-ARTIFACTS-001 §5.2 (A3): chat-made documents.
      bindings: docBindings,
      chatIdOf: (chatId, instance) => chatHistory.idOfInstance(chatId, instance),
      onBoundDocCreated: (ref) => onBoundDocCreated(ref),
      onBoundOutcome,
      landings: docLandings,
      draftFloorIo,
      resolveDocsRoot: o.resolveDocsRoot ?? interactiveDocsRoot,
      log: (m) => app.log.warn(m),
      logError: (m) => app.log.error(m),
    });
    if (draftSub !== null) {
      const sub = draftSub;
      app.log.info('interactive-draft subscription armed (filter wicked.interactive.doc.created)');
      app.addHook('onClose', async () => {
        await sub.stop();
      });
    }
  }

  // Arm the opt-in interactive STRUCTURAL-edit answering seam (task #86 final leg). Same
  // posture as the draft seam: failure to arm is LOUD but non-fatal — interactive's assist
  // loop is the fallback answerer, and this daemon must boot on a machine whose bus is broken.
  if (options?.interactiveEditEvents?.enabled === true && !refuseStubSeam('interactive-edit')) {
    const o = options.interactiveEditEvents;
    editSub = await startInteractiveEditSubscriber(adapter, {
      ...busOf(o.dbPath),
      // A3: a document a chat proposal is still drafting or landing takes no structural edit.
      isDocBusy: (documentId, projectId) => {
        const b = docBindings.get(`${projectId ?? '_unfiled'}/${documentId}`);
        return b !== null && b.attempts.some((a) => a.outcome === undefined && (a.launchingAt !== undefined || a.launchedAt !== undefined || a.emittedAt !== undefined));
      },
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.ledgerPath !== undefined ? { ledgerPath: o.ledgerPath } : {}),
      ...(o.editDir !== undefined ? { editDir: o.editDir } : {}),
      ...(o.clisJson !== undefined ? { clisJson: o.clisJson } : {}),
      // The roster WITH standing when no override is set (F-RECON-002/003).
      roster: rosterWithStanding,
      // The draft skill the preset runs (draft-skill.ts): asked once, for the arm log line (crew#935).
      skillHeld: armSkillHeld,
      ...armAfter,
      // The demo-kind gate: a demo doc's step feedback is declined with an honest error status
      // (demos are made by the Demo experience's `demo` preset now, studio#373).
      resolveDocsRoot: o.resolveDocsRoot ?? interactiveDocsRoot,
      onRunFiled: fileRun,
      log: (m) => app.log.warn(m),
      logError: (m) => app.log.error(m),
    });
    if (editSub !== null) {
      const sub = editSub;
      app.log.info('interactive-edit subscription armed (filter wicked.interactive.feedback.processed)');
      app.addHook('onClose', async () => {
        await sub.stop();
      });
    }
  }

  // ONE interactive bridge pool per daemon (two pools over one docs root would race each other
  // into starting duplicate bridges): built here so the theme seam below and the proxy routes
  // share it. The origin is read LAZILY off the bound server (#298); the bus dir is the daemon's.
  // crew#2206: a key a crashed run left in a document's project.json does not outlive the next boot.
  if (bridgeCredentials !== undefined) sweepStaleKeys(defaultInteractiveRoot());
  const interactiveBridges = new InteractiveBridgePool({
    allowLocalFilePicker: auth.mode === 'off',
    log: (m) => app.log.warn(m),
    debug: (m) => app.log.debug(m),
    studioOrigin: () => boundOrigin(app.server.address()),
    busDataDir: options?.interactiveBridge?.busDataDir ?? null,
    ...(bridgeCredentials !== undefined ? { credentials: bridgeCredentials } : {}),
    ...(options?.interactiveBridge?.spawn !== undefined ? { spawn: options.interactiveBridge.spawn } : {}),
  });
  // crew#2225: a close before the bind must not wait out a bridge request that is waiting for it (preClose runs before the
  // subscribers' onClose hooks drain their handlers).
  app.addHook('preClose', async () => { interactiveBridges.stopWaiting(); });

  // EP-C4: theme learning. Shares the edit seam's ledger instance (one file, one writer) and its
  // handoff root; writes the validated tokens through the doc's bridge.
  if (options?.interactiveThemeEvents?.enabled === true && !refuseStubSeam('interactive-theme')) {
    const o = options.interactiveThemeEvents;
    const resolveDocsRoot = o.resolveDocsRoot ?? interactiveDocsRoot;
    themeSub = await startInteractiveThemeSubscriber(adapter, {
      isWorkingDoc: (projectId, documentId) => isWorkingDocAt(resolveDocsRoot(projectId), documentId),
      ...busOf(o.dbPath),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.clisJson !== undefined ? { clisJson: o.clisJson } : {}),
      ...(editSub !== null ? { ledger: editSub.ledger } : {}),
      roster: rosterWithStanding,
      putLearnedTheme: putLearnedThemeViaBridge(interactiveBridges, resolveDocsRoot),
      onRunFiled: fileRun,
      log: (m) => app.log.warn(m),
      logError: (m) => app.log.error(m),
    });
    if (themeSub !== null) {
      const sub = themeSub;
      app.log.info('interactive-theme subscription armed (filter wicked.interactive.theme.learned)');
      app.addHook('onClose', async () => {
        await sub.stop();
      });
    }
  }

  // EP-C2: document reviews. Shares the edit seam's ledger instance and handoff root; reads the
  // version under review through the doc's bridge; keeps the document's authors (the creator seats
  // of its draft, edit and chat runs) out of the review.
  if (options?.interactiveReviewEvents?.enabled === true && !refuseStubSeam('interactive-review')) {
    const o = options.interactiveReviewEvents;
    const resolveDocsRoot = o.resolveDocsRoot ?? interactiveDocsRoot;
    const discoveredModels = new DiscoveredModelCatalog();
    const authorModelStore = new AuthorModelStore(join(crewStateHome(), 'interactive-edits', '_author-models', 'models.json'));
    reviewSub = await startInteractiveReviewSubscriber(adapter, {
      isWorkingDoc: (projectId, documentId) => isWorkingDocAt(resolveDocsRoot(projectId), documentId),
      ...busOf(o.dbPath),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.clisJson !== undefined ? { clisJson: o.clisJson } : {}),
      ...(editSub !== null ? { ledger: editSub.ledger } : {}),
      ...(options?.interactiveEditEvents?.ledgerPath !== undefined ? { ledgerPath: options.interactiveEditEvents.ledgerPath } : {}),
      ...(options?.interactiveEditEvents?.editDir !== undefined ? { editDir: options.interactiveEditEvents.editDir } : {}),
      roster: rosterWithStanding,
      readDocVersion: readDocVersionViaBridge(interactiveBridges, resolveDocsRoot),
      authoringRuns: (documentId, version) => authoringRunsFromLedgers(docLedgerSources(), documentId, version),
      authorModels: (runIds, seat) => authorModelStore.modelsOf(runIds, seat),
      modelCatalog: discoveredModels,
      standInConsent: async (explicit) => {
        const saved = await Promise.resolve().then(() => adapter.getSettings()).catch(() => undefined);
        return consentFor(explicit, saved?.standInReview, 'the document review', Date.now(), saved?.standInConsent);
      },
      skillHeld,
      ...armAfter,
      onRunFiled: fileRun,
      log: (m) => app.log.warn(m),
      logError: (m) => app.log.error(m),
    });
    if (reviewSub !== null) {
      const sub = reviewSub;
      app.log.info('interactive-review subscription armed (filter wicked.interactive.review.requested)');
      app.addHook('onClose', async () => {
        await sub.stop();
      });
    }
  }

  // Arm the opt-in interactive CHAT answering seam (CREW-UX-5 — the iteration ask). Same
  // posture again: failure to arm is LOUD but non-fatal. Armed AFTER the sibling seams so the
  // per-doc serialization contract (no draft/edit/chat run races another on one doc) can
  // consult their in-flight sets; docs roots resolve through the SAME per-project settings
  // store the project routes and the interactive proxy share.
  if (options?.interactiveChatEvents?.enabled === true && !refuseStubSeam('interactive-chat')) {
    const o = options.interactiveChatEvents;
    chatSub = await startInteractiveChatSubscriber(adapter, {
      ...busOf(o.dbPath),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.heartbeatMs !== undefined ? { heartbeatMs: o.heartbeatMs } : {}),
      ...(o.ledgerPath !== undefined ? { ledgerPath: o.ledgerPath } : {}),
      ...(o.chatDir !== undefined ? { chatDir: o.chatDir } : {}),
      ...(o.clisJson !== undefined ? { clisJson: o.clisJson } : {}),
      // The roster WITH standing when no override is set (F-RECON-002/003).
      roster: rosterWithStanding,
      // The draft skill the preset runs (draft-skill.ts): asked once, for the arm log line (crew#935).
      skillHeld: armSkillHeld,
      ...armAfter,
      ...(o.queueSweepMs !== undefined ? { queueSweepMs: o.queueSweepMs } : {}),
      ...(o.landingGateMs !== undefined ? { landingGateMs: o.landingGateMs } : {}),
      resolveDocsRoot: o.resolveDocsRoot ?? interactiveDocsRoot,
      isDocBusy: (documentId) =>
        (draftSub?.inFlightDocs().includes(documentId) ?? false) ||
        (editSub?.inFlightDocs().includes(documentId) ?? false),
      onRunFiled: fileRun,
      // DES-CHAT-ARTIFACTS-001 §6 (A5): a proposal-bound refine's attempt, launch record, landing record and outcome.
      bindings: docBindings,
      onBoundOutcome,
      onRunLaunched: (runId, detail) => { recordRunLaunched(audit, runTimingIndex, DAEMON_ACTOR, runId, detail); },
      landings: docLandings,
      draftFloorIo,
      log: (m) => app.log.warn(m),
      logError: (m) => app.log.error(m),
    });
    if (chatSub !== null) {
      const sub = chatSub;
      app.log.info('interactive-chat subscription armed (filter wicked.interactive.chat.posted)');
      app.addHook('onClose', async () => {
        await sub.stop();
      });
    }
  }

  // The worker stall watchdog (crew#287 detection + crew#341 escalation, armed by default
  // since perf#4). Built BEFORE the single CoreEvent subscription below so every relayed frame
  // stamps its run's liveness clock; armed (sweep interval) further down beside the seat-health
  // probe, under the same test-runner gate. Detection's sole outputs are one synthetic
  // `workerStalled` /ws frame per quiet period and a warn log; the escalation stage (default
  // `workerStallEscalateMinutes` 30 — an explicit 0 disarms) recycles the wedged cursor unit
  // (`adapter.reassignUnit`, routed to a DIFFERENT seat from the run's pool when one exists) or
  // fail-louds, reports on a `workerStallEscalated` frame, and audits `run.stall.escalated`.
  const stallWatchdog = new WorkerStallWatchdog({
    listExecuting: async () =>
      (await adapter.sessionsDetail())
        .filter((v) => v.session.status === 'executing')
        .map((v) => {
          // The CURSOR unit (shared with the manual reassign route, `core/cursor.ts`): its
          // `ord` is what `reassignUnit` validates against, and its seat is what a reassign
          // moves away from. `seats` is the run's own pool (`session.clis`) — the failover
          // candidates. Views with no units (older engines, stub adapters) keep the historical
          // `unit_ix` fallback.
          const cursor = resolveCursorUnit(v);
          // Evaluator ≠ creator across a failover: an EVALUATOR cursor avoids the seats that
          // built the work it reviews (DES-L3 PR-3E), a CREATOR cursor avoids the run's
          // evaluator seats (crew#638), and a unit the engine routed `evaluator_distinct`
          // avoids the seat it was routed away from (crew#583). A free-text unit carries no role
          // and no such routing → no constraint.
          const seatsOfRole = (role: string): string[] =>
            v.units
              .filter((u) => (u as { role?: unknown }).role === role && u.assigned_cli != null)
              .map((u) => u.assigned_cli as string);
          const cursorUnit = cursor === undefined ? undefined : v.units.find((u) => u.ord === cursor.ord);
          const routing = cursorUnit?.routing;
          const chatId = askPaths.chatOf(v.session.id);
          const cli = cursor?.cli;
          const managedLocalTurn = chatId !== undefined && cli !== undefined
            && chatTurns.turnOf(chatId, cli)?.localSeats?.includes(cli) === true;
          const avoid = [
            ...new Set([
              ...(v.cursor_review_excluded_seats
                ?? (cursor?.role === 'evaluator' ? seatsOfRole('creator') : [])),
              ...(cursor?.role === 'creator' ? seatsOfRole('evaluator') : []),
              ...(routing?.method === 'evaluator_distinct' ? [routing.was] : []),
            ]),
          ].filter((s) => s !== cursor?.cli);
          return {
            id: v.session.id,
            ord: cursor?.ord ?? v.session.unit_ix,
            ...(cursor?.cli !== undefined ? { cli: cursor.cli } : {}),
            ...(cursorUnit?.reviewer_seat ? { selectedReviewer: cursorUnit.reviewer_seat } : {}),
            ...(Array.isArray(v.session.clis) ? { seats: v.session.clis } : {}),
            ...(avoid.length > 0 ? { avoid } : {}),
            // crew#833: the seats THIS RUN benched (`benched_seats`, engine ≥ wave 6) are never a
            // failover target — the run already failed over away from them on the same error.
            ...(Array.isArray(v.session.benched_seats) && v.session.benched_seats.length > 0
              ? { benched: v.session.benched_seats.map((b) => ({ cli: b.cli, reason: b.reason })) }
              : {}),
            // crew #580 / #581: a tool cursor is notified about, never reassigned.
            ...(cursor !== undefined ? { executor: cursor.executor } : {}),
            ...(managedLocalTurn ? { managedLocalTurn } : {}),
          };
        }),
    broadcast: (frame) => broadcast(frame),
    stallMinutes: async () =>
      options?.stallWatchdog?.stallMinutes ??
      (await adapter.getSettings()).workerStallMinutes ??
      DEFAULT_WORKER_STALL_MINUTES,
    escalation: {
      // Resolved per sweep so a PUT /settings change arms/disarms/retunes live. Test overrides
      // bypass the settings read field-by-field, same convention as `stallMinutes` above.
      // `minutes` falls back to the perf#4 default (armed at 30) the same way `stallMinutes`
      // falls back above — a stored explicit 0 still reads as OFF.
      config: async () => {
        const o = options?.stallWatchdog;
        const settings = await adapter.getSettings();
        return {
          minutes:
            o?.escalateMinutes ??
            settings.workerStallEscalateMinutes ??
            DEFAULT_WORKER_STALL_ESCALATE_MINUTES,
          action: o?.escalateAction ?? settings.workerStallEscalateAction,
          maxPerRun: o?.maxEscalations ?? settings.workerStallMaxEscalations,
          silentTurnMinutes:
            o?.silentTurnMinutes ??
            settings.workerSilentTurnMinutes ??
            DEFAULT_WORKER_SILENT_TURN_MINUTES,
        };
      },
      // The watchdog passes its failover TARGET (perf#4: a different seat from the run's pool
      // when one is available, else the current seat recycled in place); null lets the engine
      // re-run the council.
      reassign: async (runId, ord, cli) => {
        await registered.exclusive(runId, async () => {
          const run = await adapter.runView(runId);
          const cursor = run === undefined ? undefined : resolveCursorUnit(run);
          if (run?.session.status !== 'executing' || cursor?.ord !== ord) {
            throw new Error(`Run ${runId} moved on (status ${run?.session.status ?? 'gone'}, cursor ord ${cursor?.ord ?? 'none'}); nothing was reassigned.`);
          }
          await adapter.reassignUnit(runId, ord, cli ?? null);
        });
      },
      // An automated actor touching a run is a privileged action exactly like an operator
      // doing it — one audit line per escalation, needs-you or not (task #88 posture).
    },
    // wicked-studio#284: every frame the watchdog broadcasts is RECORDED here — the escalation line
    // crew#341 already wrote (`run.stall.escalated`, spelling unchanged) and now the detection line
    // too — and remembered in the index the events route serves. The trail is what survives the run
    // leaving the executing listing and this process exiting; the index is the read-side latency
    // layer, stamped with the entry's OWN ts so live and post-restart answers are the same instant.
    onFrame: (frame) => {
      const { type, session, ...detail } = frame;
      void type; // `stallFrameAction` names the action from it; the tag would only duplicate it
      const ts = audit.record(stallFrameAction(frame), STALL_WATCHDOG_ACTOR, {
        runId: session,
        detail,
      });
      stallFrameIndex.record(frame, ts);
      // The watch registry's watchdog source (§4.6): an O(1) push, never awaited.
      watchRegistry?.offerWatchdog(frame as unknown as { type: string; session?: string } & Record<string, unknown>);
    },
    // The engine's own turn ceiling fired (`stepStatus: "timed_out"`, perf#4) — audit it as
    // what it is, distinct from an operator cancel. Never sent by older engines; the ambiguous
    // "cancelled" spelling deliberately triggers nothing (fail SAFE toward notify-only).
    onTurnTimeout: ({ session, ...detail }) => {
      audit.record(
        'run.turn.timedout',
        { id: 'stall-watchdog', kind: 'system', trust: 'admin' },
        { runId: session, detail },
      );
    },
    // crew#629: a unit whose own processes are working (a test runner, a build) is not silent.
    ...(options?.stallWatchdog?.busy === null
      ? {}
      : {
          busy:
            options?.stallWatchdog?.busy ??
            ((sampler) => (runIds: string[]) => sampler.busy(runIds))(new RunLivenessSampler()),
        }),
    log: (m) => app.log.warn(m),
  });

  // The daemon's single CoreEvent subscription fans out here: cache gate prompts
  // (§3.3), cache elicitation prompts (DES-002), route terminal frames to their owning
  // per-terminal socket (by id, DES-TERMINAL-001 §6), then forward every frame — tagged
  // with its run's `project_id` when the membership table files it (DES-PROJECT-001
  // §5.2; no new socket, additive field) — to all `/ws` clients (§2.1).
  //
  // Unregistered on close: a process can build more than one server over the same
  // adapter (tests do), and a closed server's caches must stop consuming events —
  // otherwise every discarded server keeps folding state forever (listener leak).
  const stallWatchdogArmed =
    options?.stallWatchdog?.enabled ??
    !(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test');
  // Chat scopes (crew#502): the routes record one per open; the engine's own reclaims (idle TTL,
  // pool cap) and operator closes all surface as `chatClosed`, which frees the id here — removing
  // the scratch root of an engine-side reap, finishing a `DELETE`'s closing window, or cancelling
  // an open still in flight (the index is a small state machine; see `chat-scope.ts`).
  const chatScopes = new ChatScopeIndex();
  // Chat turns (F-RECON-017): which seats are mid-turn in which chat, folded from the same
  // CoreEvent stream below; `POST /chats/:id/messages` refuses a send to a busy seat and the
  // chat frames leave here stamped with the `turn_id` they answer.
  /** DES-VOICE: the notes said by voice (the inject route remembers, the event path and the events read stamp). */
  const voiceInputs = new VoiceInjectInputs();
  // ASK-C2 (DES-ASK-TEAM-CHAT-001 §5.2): the ask relay — the answer unit's deltas as chatDelta, the
  // step.completed row's output as the chatReply, both fed back through the fold below so the turn
  // index stamps them and the transcript/recorder/citations/ws consumers are unchanged.
  const askRelay = new AskRelay({
    paths: askPaths,
    turns: chatTurns,
    workOutput: (unitId) => adapter.workOutput(unitId),
    units: async (runId) => {
      const view = await adapter.runView(runId);
      return (view?.units ?? []).map((u) => {
        const la = (u as { last_attempt?: unknown }).last_attempt;
        return {
          id: u.id,
          ord: u.ord,
          status: String(u.status),
          assigned_cli: u.assigned_cli ?? null,
          modelUnavailable: u.denial_reason?.includes('model_not_in_accessible_catalog') === true,
          ...(typeof la === 'number' ? { last_attempt: la } : {}),
        };
      });
    },
    fold: (frame) => onEngineEvent(frame),
    recorderReconcile: (chat, turnId, seats) => chatDecisionRecorder?.reconcile(chat, turnId, seats),
    log: (m) => app.log.warn(m),
  });
  // Chat transcripts at rest (DES-L5, D-13): one JSONL per LIVE chat under `<state home>/chats/`,
  // written from the stamped frames below, dropped with the chat on `chatClosed`, served on
  // `GET /chats/:id.messages`.
  const chatTranscripts = new ChatTranscriptStore();
  // DES-SYSTEM-CHAT: the chat history (entries + the transcripts kept when a chat ends) and the
  // chat attachments, both under `<state home>/chats/`. Only DELETE /chats/:id removes either.
  const chatAttachments = new ChatAttachmentStore();
  const chatHistory = new ChatHistoryStore(chatTranscripts, chatAttachments);
  if (auth.mode === 'required') {
    const { repaired, unresolved } = recoverDocumentRuns(chatHistory, runTimingIndex, docBindings);
    if (repaired || unresolved) app.log.info({ repaired, unresolved }, 'Document run ownership recovery');
    chatHistory.recoverPrivateRuns(runTimingIndex);
  }
  // Chat citations (crew#561, F-RC1-117): what the seat CITED, checked against the very read roots
  // the daemon handed it. Runs off the reply's own path — after the broadcast below — and publishes
  // one `chatCitations` frame per reply; the seat's text is never edited.
  const citationsDisabled = options?.chatCitations?.disabled === true;
  const citationDeps = options?.chatCitations?.deps ?? chatCitationDeps();
  const citationLimits = options?.chatCitations?.limits;
  async function verifyReplyCitations(frame: CoreEvent, projectId: string | undefined): Promise<void> {
    const f = frame as CoreEvent & Record<string, unknown>;
    const chatId = typeof f['chat'] === 'string' ? f['chat'] : undefined;
    const cliKey = typeof f['cliKey'] === 'string' ? f['cliKey'] : undefined;
    const text = typeof f['text'] === 'string' ? f['text'] : '';
    // A NOT-ok reply is the daemon's/engine's own reason line (an eviction, a refusal): it cites
    // nothing the reader would paste, so it is not verified — and never marked.
    if (chatId === undefined || cliKey === undefined || text === '' || f['ok'] === false) return;
    const scope = chatScopes.get(chatId);
    // No scope (a chat this daemon did not open, or `kind: 'none'`/`system`) ⇒ nothing to verify
    // AGAINST. Saying "unverified" then would blame the seat for the daemon's missing roots. A
    // `[rule:<id>]` citation (DC-S7) needs no root, so a root-less chat still gets those marked.
    if (scope === undefined || (scope.repos.length === 0 && !text.includes('[rule:'))) return;
    const roots = scope.repos.map((r) => ({ absRoot: resolvePath(r.rootPath), name: r.name }));
    const turnId = typeof f['turn_id'] === 'string' ? f['turn_id'] : undefined;
    // A chat is filed by its CHAT id (`crew.chat` membership), so the project of a chat frame is
    // looked up by that — the run-keyed lookup on the relay above answers `undefined` for chats.
    const project = projectId ?? membershipIndex.projectOf(chatId);
    try {
      // DC-S7: the in-force rule ids for the chat's project (null = not readable → rule citations stay unchecked).
      const ruleIds = considerations !== null ? await considerations.inForceIds(project ?? null) : null;
      const result = await verifyCitations(text, roots, citationDeps, { ...citationLimits, ruleIds });
      const out = citationsFrame(
        {
          chat: chatId,
          cliKey,
          ...(turnId !== undefined ? { turn_id: turnId } : {}),
          ...(project !== undefined ? { project_id: project } : {}),
        },
        result,
      );
      if (out !== null) {
        broadcast(out as unknown as CoreEvent);
        // ...and into the transcript, so a reload still shows the marks (api-types 0.68.0): the
        // verdicts are their own append-only record, folded onto their reply by the reader.
        chatTranscripts.recordCitations(out);
      }
    } catch (err: unknown) {
      // Loud-non-fatal: a reply is never held hostage to its own verification.
      app.log.warn(
        `[chat] citation verification failed for ${chatId}/${cliKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // crew#619: see declaration of chatRetained/runToChat above (before the hydration block).
  // linkChatRun populates both maps and is called from the hydration block (function-hoisted)
  // and from the launch route (via RoutesRuntime.linkChatRun).
  function linkChatRun(chatId: string, runId: string): void {
    runToChat.set(runId, chatId);
    const existing = chatRetained.get(chatId);
    if (existing !== undefined) {
      existing.add(runId);
    } else {
      chatRetained.set(chatId, new Set([runId]));
    }
  }
  // Boot reaper (crew#502 hardening, W6): the scratch namespaces of daemons that died without
  // closing their chats (`<tmp>/wicked-crew-chats/<pid>-*` with a dead pid) are removed once, here,
  // under the same real-directory/ownership checks a live close applies. Not under vitest: the
  // suites build many servers and must never touch the developer's real temp namespace.
  if (!(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test')) {
    const reaped = reapStaleChatNamespaces();
    if (reaped.length > 0) {
      app.log.info(`chat scratch: reaped ${reaped.length} namespace(s) of dead daemons: ${reaped.join(', ')}`);
    }
    // Clear orphaned transcripts at boot. Transcripts for promoted runs that are still
    // non-terminal (rehydrated above into chatRetained) are PRESERVED so Continue-in-Build
    // prefill remains reproducible across a daemon restart (crew#619).
    // DES-SYSTEM-CHAT: the chats the previous process left open are closed into the history first,
    // so clearing their live transcripts below never loses a conversation.
    const kept = chatHistory.closeOrphaned();
    if (kept > 0) app.log.info(`chat history: closed ${kept} chat(s) the previous daemon left open (history kept)`);
    chatTranscripts.clearOrphaned(new Set(chatRetained.keys()));
  }
  // Power mode spike 3: the working-document service is built further down; it hears the frames through this one
  // subscription (late-bound), never a second `adapter.onEvent`.
  let workingDocTap: ((event: CoreEvent) => void) | null = null;
  const onEngineEvent = (frame: CoreEvent): void => {
    // studio#1522 (DES-2007b): ONE relay time per live frame, read once here. It rides the frame to `/ws` as
    // `relayAt` and is handed to the stall watchdog below, so `/system`'s `lastEventAt` and the browser's frame share
    // one server instant (a live frame used to carry no time, and a browser could only compare its own arrival times).
    // Its own field, not `ts`: `ts` is the engine's capture time in the durable log, a few ms earlier for the same
    // frame, and one field must not carry two times.
    const relayAt = Date.now();
    const event: CoreEvent = { ...frame, relayAt };
    gateCache.ingest(event);
    workingDocTap?.(event);
    // `GET /search`: frames keep the index current (a no-op until the first search).
    searchService?.ingest(event);
    elicitationCache.ingest(event);
    askServer.ingest(event);
    seatHealth.ingest(event);
    skillUsage?.ingest(event);
    // ASK-C2: a path run's unit + terminal frames become the chat's frames (re-entering this fold
    // as chatDelta / chatReply, which the relay ignores — no recursion).
    if (typeof event.session === 'string') void askRelay.onCoreEvent(event);
    if (event.type === 'chatClosed' && typeof event.chat === 'string') {
      chatScopes.closed(event.chat);
      // DC-S4b: whatever the chat's open turns gathered is recorded now — into the ledger and onto
      // /ws. The transcript's `decisions` record follows the transcript's OWN retention (D-13): a
      // non-retained chat's file is dropped below before this settles, and `recordDecisions` never
      // recreates a gone file; a chat retained for its promoted run keeps the file and gets the
      // record. Nothing a reader could still open is missing it (codex r1, answered).
      void chatDecisionRecorder?.closed(event.chat);
      considerations?.chatClosed(event.chat);
      // crew#619: retain the transcript when a promoted run is still live — the chat may be
      // idle-TTL'd before the run finishes, and Continue-in-Build needs the transcript.
      // DES-SYSTEM-CHAT: any close (Close, idle, pool cap, DELETE) keeps the transcript in the
      // history first; DELETE then removes the history entry itself.
      chatHistory.closed(event.chat, 'engine_closed');
      const retaining = chatRetained.get(event.chat);
      if (retaining === undefined || retaining.size === 0) {
        // ONE mechanism for DELETE / idle / pool_cap alike: the transcript goes with the chat.
        chatTranscripts.drop(event.chat);
      }
    }
    // Stamp BEFORE folding: the closing `chatReply` is the frame most worth correlating — and the
    // one the transcript records (only a stamped reply is persisted; a straggler after the close
    // carries no `turn_id` and cannot recreate the file).
    const stamped = chatTurns.decorate(event);
    // crew#618 Acceptance 1: rewrite the chatReply frame ONCE — before both observe (persist) and
    // broadcast (/ws → studio render/promote). `observe`'s own rewrite pass is then a no-op.
    // DES-VOICE: a note said by voice says so on its queued/injected frames ("You (by voice)").
    const rewritten = voiceInputs.stamp(chatTranscripts.rewriteEvent(stamped));
    chatTranscripts.observe(rewritten);
    // DC-S4b: the seat's `wicked-decisions` block was cut out of the reply above; the recorder takes
    // it (once) and, when every seat of the turn has answered, records the operator's words — off
    // the hot path, never awaited here. A `chatSessionFailed` ends a seat's part with no reply.
    if (rewritten.type === 'chatReply' || rewritten.type === 'chatSessionFailed') {
      const f = rewritten as CoreEvent & Record<string, unknown>;
      const chat = typeof f['chat'] === 'string' ? f['chat'] : undefined;
      const cliKey = typeof f['cliKey'] === 'string' ? f['cliKey'] : undefined;
      if (chat !== undefined && cliKey !== undefined) {
        const block = rewritten.type === 'chatReply' ? chatTranscripts.takeDecisionsBlock(chat, cliKey) : null;
        // A2: the reply's `wicked-make` blocks (cut above, never shown) become a proposal card, resolved off this path.
        const makeBlocks = rewritten.type === 'chatReply' ? chatTranscripts.takeMakeBlocks(chat, cliKey) : [];
        // DES-CATALOG-002 §4.6: every settled seat part of a turn (a reply with or without blocks, or a failed seat) also
        // settles the turn's hold on a job proposal, so a correction that wrote no revision releases it at once.
        if (makeBlocks.length > 0 || typeof f['turn_id'] === 'string') {
          chatProposals?.onReply({
            chat,
            cliKey,
            ...(typeof f['turn_id'] === 'string' ? { turnId: f['turn_id'] } : {}),
            ok: f['ok'] === true,
            blocks: makeBlocks,
          });
        }
        void chatDecisionRecorder?.onReply({
          chat,
          cliKey,
          ...(typeof f['turn_id'] === 'string' ? { turnId: f['turn_id'] } : {}),
          ok: f['ok'] === true,
          block,
          kind: rewritten.type === 'chatReply' ? 'reply' : 'failed',
        });
      }
    }
    chatTurns.observe(event);
    // Only feed the watchdog when its sweep is (or will be) armed: sweeping is what
    // prunes its per-run maps, so ingesting while disabled grows without bound
    // (Copilot on #301).
    if (stallWatchdogArmed) stallWatchdog.ingest(event, relayAt);
    terminals.route(event);
    // Skills keystone: a live run pins the snapshot generation it may be reading; its terminal
    // frame releases the pin and reaps generations no other live run holds (design v3 §1).
    skillsRuntime?.observe(event);
    const session = typeof event.session === 'string' ? event.session : undefined;
    const projectId = session !== undefined ? membershipIndex.projectOf(session) : undefined;
    // crew#2144: a terminal's bytes (a sign-in link or token among them) go only to the socket attached to that
    // terminal, through the hub above (`/ws/terminals/:id`, human-only). `/ws` admits every authenticated actor, agent
    // tokens included, so they are never broadcast; `terminalOpened`/`terminalExited` carry no bytes and still are.
    if (rewritten.type !== 'terminalOutput') {
      broadcast(projectId !== undefined ? ({ ...rewritten, project_id: projectId } as CoreEvent) : rewritten);
    }
    // crew#561: the citations in that reply, checked against the chat's read roots — AFTER the
    // broadcast (the answer is never delayed by verification) and never awaited on this path.
    if (!citationsDisabled && rewritten.type === 'chatReply') void verifyReplyCitations(rewritten, projectId);
    // Standing orders (behaviour 10): a gate that opened may be one an order answers, holds or
    // reports — after the gate cache folded it, so the order's decision carries the right ord.
    void standingOrderEvaluator?.onEvent(event);
    // The watch registry (TR-W5a, G3): synchronous, O(1), never awaited, never throws.
    watchRegistry?.offer(event);
    // crew#1508: the reap may retain a dirty tree before or after runCancelled. The archive path
    // never deletes a mark (a pending chain must still read it); a re-dispatch clears the run's
    // marks below (a failed run resumed: its earlier terminal reap outcome is stale), and the
    // bounded history evicts the oldest. A cancelled run is never resumed (the resume route
    // refuses it; a campaign same-id relaunch waits for the reap, core#1433).
    if (event.type === 'worktreeRetained' && session !== undefined && typeof event.path === 'string') {
      retainedTrees.set(session, event.path);
      if (retainedTrees.size > 1000) retainedTrees.delete(retainedTrees.keys().next().value!);
      if (cancelledRuns.has(session)) void archiveRunCodebase(session, 'run_end', undefined, true);
    }
    // DC-S7: a unit attempt's output landed — what its rules were, and which it cited (one fact per
    // (run, ord, attempt); the read itself answers GET …/considered). Off the hot path.
    if (event.type === 'unitOutputCaptured' && session !== undefined) {
      const ev = event as CoreEvent & { ord?: unknown; unitOrd?: unknown; attempt?: unknown };
      const ord = typeof ev.ord === 'number' ? ev.ord : typeof ev.unitOrd === 'number' ? ev.unitOrd : undefined;
      if (ord !== undefined) void considerations?.onUnitCaptured(session, ord, typeof ev.attempt === 'number' ? ev.attempt : 0);
      // crew#720: the deliver unit's output landed — whatever its verdict, archive the tree now.
      // Only a unit this daemon saw dispatched as crew's deliver script qualifies, so no other
      // unit's capture costs an engine read (the release smoke's mixed-roster timing, S04).
      const key = ord !== undefined ? archiveKey(session, ord) : undefined;
      // A run whose dispatch this daemon never saw (redriven at boot before the subscription opened,
      // codex r1) is checked against its view once: the capture may be its deliver unit's.
      const unseen = !observedRuns.has(session);
      if (key !== undefined && (deliverDispatches.delete(key) || unseen)) {
        observedRuns.add(session);
        void adapter
          .runView(session)
          .then((view) => {
            if (view === undefined) return undefined;
            if (unseen && deliverUnitOf(view)?.ord !== ord) return undefined;
            return archiveRunCodebase(session, 'deliver', view);
          })
          .catch(() => undefined);
      }
    }
    if ((event.type === 'unitDispatched' || event.type === 'toolExecutorDispatched') && session !== undefined) {
      retainedTrees.delete(session);
      cancelledRuns.delete(session);
      if (observedRuns.size > 5000) observedRuns.clear();
      observedRuns.add(session);
    }
    // crew#720: crew's deliver script is recognised by its own refusal marker in the dispatched
    // command (the structural mark `deliverUnitOf` reads, crew#720 S3).
    const dispatched = deliverDispatchKey(event);
    if (dispatched !== null) {
      if (deliverDispatches.size > 1000) deliverDispatches.clear();
      deliverDispatches.add(dispatched);
    }
    // The delivered-PR record (CREW-UX-8, crew#321): resolved once per run at its terminal
    // frame, best-effort, off the hot path — see `resolveRunDelivery` above for why BOTH
    // terminal frames trigger it and why a failed deliver is a no-op. THEN the delivery-
    // derivation cache warms this run (after, so a just-recorded PR URL skips the git pair),
    // healing the DTO's stranded/vacuous/none label in seconds instead of at the next sweep.
    if (
      (event.type === 'sessionCompleted' || event.type === 'sessionFailed' || event.type === 'runCancelled') &&
      session !== undefined
    ) {
      const cancelled = event.type === 'runCancelled';
      if (cancelled) {
        cancelledRuns.add(session);
        if (cancelledRuns.size > 1000) cancelledRuns.delete(cancelledRuns.values().next().value!);
      }
      // crew#619: when a run that was linked to a chat terminates, release the retention hold and
      // drop the transcript if the chat was already reclaimed (not in chatScopes).
      const linkedChat = runToChat.get(session);
      if (linkedChat !== undefined) {
        runToChat.delete(session);
        const retaining = chatRetained.get(linkedChat);
        if (retaining !== undefined) {
          retaining.delete(session);
          if (retaining.size === 0) {
            chatRetained.delete(linkedChat);
            if (!chatScopes.has(linkedChat)) {
              chatTranscripts.drop(linkedChat);
            }
          }
        }
      }
      // `ended_at` (crew#496 / studio#230; api-types 0.38.0): the durable record first (`run.ended`),
      // then the index — the `run.delivered` write order. Synchronous, on the frame, so the DTO dates
      // the run the instant it terminals. IDEMPOTENT per run: a resume/retry re-terminal (or any
      // second terminal frame) finds the run already dated and writes nothing; a restart re-reads the
      // trail (newest entry wins) instead of re-emitting. The one hole — a crash between the engine's
      // status write and this record — leaves that run ABSENT, never null (the wire contract).
      if (!runTimingIndex.hasRecordedEnd(session)) {
        const endedTs = audit.record('run.ended', DAEMON_ACTOR, {
          runId: session,
          detail: { status: event.type },
        });
        if (endedTs > 0) runTimingIndex.setEnded(session, endedTs);
      }
      void resolveRunDelivery(session)
        // crew#720: the final-codebase zip, before the sweep below can remove the worktree.
        .then(() => archiveRunCodebase(session, 'run_end', undefined, cancelled))
        // crew#620 Acceptance 3: sweep the delivered run's worktree once the PR is open.
        // Best-effort — a sweep error must never fail the terminal frame.
        .then(async () => {
          if (deliveryIndex.urlFor(session) !== undefined) {
            try {
              const repoRef = (await adapter.runView(session))?.session.repo_ref;
              if (repoRef !== null && repoRef !== undefined) {
                const repos = await adapter.listRepos();
                const repoRoot = repos.find((r) => r.id === repoRef)?.root_path;
                if (repoRoot !== undefined) {
                  await sweepDeliveredWorktree(session, repoRoot, (m) => app.log.info(m));
                }
              }
            } catch (err: unknown) {
              app.log.warn(
                `[runs] worktree sweep failed for ${session}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        })
        .then(() => deliveryCache.warm(session))
        // Wave 6 (F-7R2-014): a terminal `qe-author-tests` run registers its TEST SET — the
        // produced tests as the verify phase judged them — AFTER the delivery record resolved, so
        // the set carries the PR URL when the engine's deliver phase opened one. Best-effort:
        // registration never fails the run; a non-qe run is a no-op. `runCancelled` is a terminal
        // frame too (review L-2 of #536): a run the operator cancelled after verify passed still
        // has a set worth showing (`run_status: 'cancelled'`).
        .then(() =>
          registerTestSetForRun(
            {
              adapter,
              audit,
              index: testSets,
              deliveryUrlFor: (runId) => deliveryIndex.urlFor(runId),
              labelFor: (runId) => {
                const attach = groupIndex.attachOf(runId);
                return attach !== undefined && 'label' in attach ? attach.label : undefined;
              },
              log: (m) => app.log.info(m),
            },
            session,
          ),
        )
        .catch((err: unknown) => {
          app.log.warn(
            `[testing] test-set registration for ${session} failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
    }
    // A completed ONBOARDING run refreshes the project graph(s) its repo belongs to (F-2R2-008):
    // bounded (plain refresh — unchanged members skip; one project at a time; at most two rounds),
    // off the hot path, logged. Only runs THIS daemon launched are known here, by design.
    // crew#552: an onboarding completion queues its capture; a chained capture's end frees the slot.
    onboardingCapture.onEvent(event);
    // Owner-only chat runs are no input to run learnings (the service's adapter hides them too).
    if (session === undefined || !isPrivateChatRun(chatRunPrivacy, session)) runLearnings.onEvent(event);
    recordBaseUnfetched(event, audit, DAEMON_ACTOR, (message) => app.log.warn(message));
    // crew-0183: a run resolved its base, so its D8 re-indexes its repo's graph at that base; the repo watcher brings
    // the graph back to the checkout once nothing holds it. Any launch, crew's or the engine's own (campaign nodes).
    if (event.type === 'runBaseResolved' && session !== undefined) {
      // A lookup that fails or finds no view yet is tried again (codex r2: one miss lost the invalidation for good).
      const note = (tries: number): void => {
        void adapter.runView(session).then(
          (v) => {
            const repo = v?.session.repo_ref;
            if (typeof repo === 'string' && repo !== '') { void repoWatcher.noteLaunch(repo); return; }
            if (v === undefined && tries < 3) setTimeout(() => note(tries + 1), 2_000).unref?.();
          },
          () => { if (tries < 3) setTimeout(() => note(tries + 1), 2_000).unref?.(); },
        );
      };
      note(0);
    }
    unitInspect.onEvent(event as unknown as Record<string, unknown>);
    if (event.type === 'sessionCompleted' && session !== undefined) {
      const onboardedRepo = adapter.onboardedRepoOf(session);
      if (onboardedRepo !== undefined) {
        // crew-0183: a newly onboarded repo is watched from now (its first poll indexes any edit made since the index).
        repoWatcher.wake();
        void refreshProjectGraphsForRepo(adapter, onboardedRepo, {
          log: (m) => app.log.info(m),
        }).catch((err: unknown) => {
          app.log.warn(
            `[projects] auto-refresh after onboarding ${onboardedRepo} failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
    }
    // The foundation record's evidence pointer (§3.2 row 3): a project-bound run that completes
    // gets its run-scope pointer written, best-effort, off the hot path.
    if (event.type === 'sessionCompleted' && session !== undefined && projectId !== undefined) {
      void (async () => {
        try {
          const view = await adapter.runView(session);
          const repoRef = view?.session.repo_ref ?? null;
          const repoRoot =
            repoRef !== null
              ? ((await adapter.listRepos()).find((r) => r.id === repoRef)?.root_path ?? null)
              : null;
          // The STORED scope, not a derived spelling: `Project.scope` is the designed tenancy
          // seam (ADR §3.1 — a future `org:<o>/project:<id>` prefix must not strand pointers).
          const project = await adapter.projectGet(projectId);
          await writeRunEvidencePointer(
            adapter,
            project?.scope ?? `project:${projectId}`,
            session,
            repoRoot,
            (m) => app.log.warn(m),
          );
        } catch (err) {
          app.log.warn(
            `[projects] evidence-pointer lookup for ${session} failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      })();
    }
  };
  // The repo watcher (crew-0183): onboarded repos' code maps follow their checkouts. The engine writes the repo graph
  // (`indexRepoGraph`, under the lock a launch's D8 takes); the project graphs refresh through the onboarding hook's
  // own function. Built always (its routes and diagnostics answer); polling only in the daemon.
  const repoWatchEnvOn = repoWatchEnabledByEnv();
  const repoWatcher = new RepoWatcher({
    listRepos: () => adapter.listRepos(),
    runViews: async () => (await adapter.runViewsSnapshot()).views,
    indexRepoGraph: (repoId) => adapter.indexRepoGraph(repoId),
    repoGraphIndexed: (repoId) => adapter.repoGraphIndexed(repoId),
    indexBudget: async (root) => {
      const b = await adapter.indexBudget(root);
      return { budgetMs: b.budgetMs, trackedFiles: b.trackedFiles };
    },
    refreshProjects: async (repoId) => {
      const out = await refreshProjectGraphsForRepo(adapter, repoId, { cause: `the repo watcher re-indexed ${repoId}`, fresh: true, log: (m) => app.log.info(m) });
      // A link step that did not publish (writer lock busy, a member mid-index) is owed too: a quiet
      // repo triggers no other refresh, so without the retry the project would stay unlinked.
      return (
        out.lookupFailed !== true &&
        out.failed.length === 0 &&
        out.refreshed.every((p) => p.failed.length === 0 && p.linkFailed === undefined && p.readersFailed === undefined)
      );
    },
    statePath: join(crewStateHome(), 'repo-watch.json'),
    stateHome: crewStateHome(),
    enabled: repoWatchEnvOn,
    log: (m) => app.log.info(m),
  });
  registerRepoWatchRoutes(app, repoWatcher);
  const offEvent = adapter.onEvent(onEngineEvent);
  // Skills keystone (codex round 4): every launch the daemon hands the engine — run, resume, gate
  // answer, campaign — opens a generation pin BEFORE the engine call, released only by the engine's
  // `skillsSnapshotHanded` report or the terminal frame (live-generations.ts). Unregistered on
  // close like the event listener.
  const offLaunch = adapter.onLaunch((notice) => {
    membershipIndex.onLaunch(notice);
    skillsRuntime?.launched(notice);
  });
  app.addHook('onClose', async () => {
    offEvent();
    offLaunch();
  });

  // (The seat-health `--version` recovery probe that armed here is retired — perf recon
  // fix #3; see seat-health.ts. Recovery = the seat's next real `ok` output.)

  if (repoWatchEnvOn && (options?.repoWatch?.enabled ?? !(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test'))) {
    repoWatcher.start();
    app.addHook('onClose', async () => {
      await repoWatcher.stop();
    });
  }

  // Clickjacking guard (frame-guard.ts): who may frame the daemon's pages, on every response. FIRST
  // onRequest hook, so a preflight 204, a 403 or a 401 answered by a later hook carries it too.
  const frameDirective = registerFrameGuard(app, { allowedOrigins: auth.allowedOrigins });
  // crew#1359: a 500 answers a code and a generic message (the detail stays in the log); other 5xx bodies lose any
  // absolute file path. One hook over every route, thrown errors included (server-error-body.ts).
  registerServerErrorBody(app);
  // A recording's throwaway daemon (env-armed; a no-op on every ordinary daemon): its marker route and write deny list.
  registerScratchMode(app);

  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    // crew#1048: CORS is reflected only for origins allowed to read (origin-guard.ts); the refusal
    // itself is the hook registered after the websocket plugin, below.
    const policy = { mode: auth.mode, allowedOrigins: auth.allowedOrigins };
    if (origin && corsAllowed(origin, policy)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      // A cross-origin studio (split-host) can only read the Bearer challenge if it is exposed.
      reply.header('Access-Control-Expose-Headers', 'WWW-Authenticate');
    }
    if (req.method === 'OPTIONS') {
      await reply.code(204).send();
    }
  });

  // Tolerate an empty body on application/json POSTs (some actions take no body).
  // Default Fastify v5 rejects "" with FST_ERR_CTP_EMPTY_JSON_BODY.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '' || body === undefined || body === null) return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      // A syntactically invalid body is the CLIENT's error: without an explicit statusCode
      // Fastify reports a parser error as a 500, which misfiles "you sent `{not json`" as a
      // server fault — on the elicitation answer path that told an operator the daemon broke
      // when their request did. 400 matches Fastify's own default JSON parser
      // (FST_ERR_CTP_INVALID_JSON) and every schema-level 400 these routes already return.
      // The message is a fixed one, never JSON.parse's: V8 quotes the body around the bad token
      // (`Unexpected token 's', ..."{"value": sk-…"... is not valid JSON`), and Fastify both
      // answers and logs it, so an unquoted `PUT /mcp/servers/:name/secret` value would leave the
      // broker in the response and the log (DES-MCP-TOOLS-001 D-2).
      done(Object.assign(new Error('the request body is not valid JSON'), { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON' }));
    }
  });

  await app.register(fastifyWebsocket, { options: { handleProtocols: selectWsProtocol } });
  // A successful upgrade's 101 is written by `ws` itself, past both frame-guard hooks.
  guardUpgrades(app.websocketServer, frameDirective);

  // Identity (401) + trust (403) hooks. Ordering is load-bearing twice over:
  // AFTER the CORS hook, so an OPTIONS preflight (which carries no
  // Authorization by design) is answered 204 above and never reaches the token
  // check — and AFTER the websocket plugin, whose own onRequest hook flags
  // upgrade requests (`request.ws`); if auth 401s first, that flag is never
  // set and the plugin's onResponse cleanup skips destroying the raw upgrade
  // socket, which then holds `app.close()` open forever.
  // crew#1048: which pages may talk to us at all when auth is off (origin-guard.ts). A 403 here, like the
  // auth hooks, must come AFTER the websocket plugin's own hook for the same reason: a refused
  // upgrade has to be one the plugin knows about, or its socket holds `app.close()` open.
  app.addHook('onRequest', async (req, reply) => {
    const refused = refuseRequest(
      {
        method: req.method,
        path: req.url.split('?')[0] ?? req.url,
        host: req.headers.host,
        origin: req.headers.origin,
        secFetchSite: header(req.headers['sec-fetch-site']),
        upgrade: header(req.headers.upgrade),
      },
      { mode: auth.mode, allowedOrigins: auth.allowedOrigins },
    );
    if (refused === null) return;
    await reply.code(403).send({ code: 'origin_refused', error: refused });
    return reply;
  });
  registerAuthHooks(app, auth, new InstallConsent({ resolveUnit: installUnitResolver(CoreAdapter.estateScopeResolver()), runView: (id) => adapter.runView(id), log: (m) => app.log.info(m) }), bridgeCredentials === undefined ? undefined : { credentials: bridgeCredentials, audit: (user, detail) => void audit.record('delegation.used', user, { detail }), isLive: (root) => interactiveBridges.holdsLive(root), rootFor: (projectId) => workingDocRoot(adapter, projectSettings, projectId) } /* the root the proxy keys its bridge on */);

  const decisionLedger = new DecisionLedger();
  const decisionFrames = {
    authMode: () => auth.mode,
    record: (id: string) => decisionLedger.record(id),
    visible: (record: DecisionRecord, actorId: string | null) => decisionVisibleTo({
      authMode: () => auth.mode,
      runHidden: (runId, who) => plainChatRunHidden(chatRunPrivacy, runId, who),
      chatHistory: () => chatHistory,
    }, record, actorId),
  };

  app.get('/ws', { websocket: true }, (socket, req) => {
    // A revoked token ends its sockets (1008): the bearer is verified at the upgrade only.
    const bearer = bearerHashOf(req);
    if (bearer !== null) auth.tokens?.bind(bearer, socket as unknown as BoundSocket);
    // Late-join gets no replay; the studio reconciles with a one-shot GET /runs.
    // Owner-only plain-chat runs: frames about such a run reach only its opener's sockets (the actor is pinned at upgrade).
    const wsActor = (req as { actor?: Actor }).actor;
    const wsActorId = wsActor?.id ?? null;
    // Output boundary (G17): the audience of EVERY frame is derived here, at the last point before the socket write, from all the
    // run and chat ids it names at any depth (team rows, interactive and project relays, tool records, chained runs), not only
    // the top-level `session` or `chat` (api/chat-run-privacy.ts `frameHiddenFrom`; fail closed, local mode untouched).
    registerClient(socket as unknown as WebSocket, (frame) => !frameHiddenFrom(chatRunPrivacy, frame, wsActorId) && !decisionFrameHidden(decisionFrames, frame, wsActor));
  });

  // One dedicated WS channel per PTY: /ws/terminals/:id (DES-TERMINAL-001 §6).
  registerTerminalWs(app, adapter, terminals, {
    bearerOf: bearerHashOf,
    bind: (hash, ws) => auth.tokens?.bind(hash, ws as unknown as BoundSocket),
  });

  // Resolved HERE (not at the static-serving block below) because the routes need it too:
  // diagnostics reads the bundle's shipped version manifest from the same root the static
  // handler serves. One resolution, two consumers.
  const studioRoot = options?.studioRoot ?? defaultStudioRoot();
  // (DES-EDITOR-CONFORMANCE-HOST, e2e F18) The engine runs an editor-plugin run's conformance cases on this host: it
  // reads crew's conformance runtime and this studio dist from the daemon's environment.
  exportEngineConformanceEnv(studioRoot);
  // (PLAN G12) And the managed headless shell as the daemon's `WICKED_CHROME`, for the engine's `draft_render` step (an
  // operator's own value wins); the provisioner exports it again whenever it makes or finds the runtime.
  exportManagedChrome(conformanceRuntimeRoot());

  // DES-MCP-TOOLS-001 S2: the registry over `<state home>/mcp` (created on the first save).
  const mcpRegistryStore = new McpRegistryStore();
  const mcpSecrets = platformSecretStore();
  // The data gate (below) probes a Toolbox-runtime source's preview; the registry is built first.
  let toolboxProber: DataGate | null = null;
  const mcpRegistry = new McpRegistry({
    store: mcpRegistryStore,
    secrets: mcpSecrets,
    toolboxProbe: (config, secret) => (toolboxProber === null ? Promise.resolve({ ok: false as const, error: 'the data gate is not ready' }) : toolboxProber.toolboxProbe(config, secret)),
    probe: probeMcpServer,
    // Read the worker home at request time: `PUT /settings` can move it (applyWorkerConfigRoot).
    discover: (managed) => discoverMcpServers({ workerHome: engineWorkerHome(process.env['WICKED_WORKER_HOME']) }, managed),
  });
  // S3: every brokered call is judged by the in-process engine (the token registry is the
  // engine's, process-global), recorded to `<state home>/mcp/calls.ndjson`, and published on /ws
  // and the engine's bus. A bus that is not attached only loses the event; the record is the record.
  // S7: the same file (one serialized chain) is what `GET /mcp/usage` reads back and folds.
  const mcpCallRecords = new McpCallRecordFile();
  // DES-KNOWLEDGE-DATA-001 §7: the data gate. Every agent read of a live source (`mcp:<source>/<tool>`) and the
  // person's own query pass through it; the Toolbox runtime's processes are its supervisor's, one per source,
  // from the pinned, checksum-verified binary in the state home (downloaded on first use).
  const sourceReads = new SourceReadLog();
  const toolboxBinary = new ToolboxBinary();
  const toolboxSupervisor = new ToolboxSupervisor({ binary: () => toolboxBinary.ensure(), runRoot: toolboxRunRoot() });
  const dataGate = new DataGate({
    store: mcpRegistryStore,
    catalogs: mcpRegistry.catalogs,
    secret: (ref) => resolveSecret(ref, mcpSecrets),
    hasSavedSecret: (ref) => mcpRegistry.hasSavedSecret(ref),
    // (DES-MCP-OAUTH) The registry's sign-ins: one token cache and one write-back lock for every caller.
    signedIn: (config, stored) => mcpRegistry.sentValue(config, stored, true),
    record: sourceReads,
    audit,
    resolver: () => CoreAdapter.estateScopeResolver(),
    lister: () => CoreAdapter.mcpToolLister(),
    judge: () => CoreAdapter.mcpCallJudge(),
    toolbox: toolboxSupervisor,
    log: (m) => app.log.warn(m),
    // DES-PM-001 §3.2: a project's live repo members, for every tracker set (read on each call).
    members: async (projectId) => (await adapter.projectMembers(projectId)).filter((m) => m.member_kind === 'crew.repo').map((m) => m.member_ref),
  });
  toolboxProber = dataGate;
  app.addHook('onClose', async () => {
    // crew#1752: resolves once every adapter has exited and its run directory is gone.
    await toolboxSupervisor.stopAll();
  });
  // DES-KNOWLEDGE-DATA-001 §4.1: every stored catalog's STRUCTURE (never a row) is projected into estate's knowledge
  // plane, keyed by the registry id; what was described before this release is projected once, off the boot path.
  // crew#1328: the acknowledgements are kept beside the registry with the generation estate took. After a restart one
  // is provisional (crew#1741): the boot backfill admits the source once estate is seen to still hold that generation
  // (one cheap read, before the source's projection), or once the projection lands.
  const sourceProjector = new SourceProjector({ call: announcingEstate((tool: string, args: Record<string, unknown>) => callEstateTool(tool, args), announceShared), store: mcpRegistryStore, catalogs: mcpRegistry.catalogs, log: (m) => app.log.warn(m), acksFile: join(mcpRegistryStore.directory, 'knowledge-acks.json') });
  mcpRegistry.catalogs.onWritten = (name) => sourceProjector.written(name);
  // crew#1328: a restored generation changes what estate must hold for a source with no catalog written.
  mcpRegistry.onSourceChanged = (name) => sourceProjector.written(name);
  void sourceProjector.backfill();
  // DES-PM-001 §3.4: every linked tracker (and every retired one) projected into estate, reconciled; a tracker's
  // link state shows on its TrackerLink. The boot backfill sends what estate may not hold yet.
  // crew#1352: the store is a bounded cache; each run's `run.launched` entry is the durable record of its addresses.
  const trackerAddresses = new TrackerAddresses(undefined, { launched: { of: (runId) => runTimingIndex.addressesOf(runId), all: () => runTimingIndex.allAddresses() } });
  const trackerProjector = new TrackerProjector({ call: announcingEstate((tool: string, args: Record<string, unknown>) => callEstateTool(tool, args), announceShared), store: mcpRegistryStore, addresses: () => trackerAddresses.all(), delivered: (runId) => deliveryIndex.urlFor(runId), log: (m) => app.log.warn(m) });
  // A delivered PR joins the trail (`closes`) at the next reconcile; this one runs every ten minutes as well.
  const trackerTimer = setInterval(() => trackerProjector.changed(), 10 * 60_000);
  trackerTimer.unref?.();
  app.addHook('onClose', async () => clearInterval(trackerTimer));
  mcpRegistry.trackerProjection = trackerProjector.projection;
  mcpRegistry.onRestored = () => trackerProjector.changed();
  mcpRegistry.onTrackersChanged = () => trackerProjector.changed();
  // crew#1328, crew#1354: a removed source's structure and a removed PM entry's trackers are erased from estate, each by
  // the one writer of its id (the registry keeps the tombstones, so a restart before estate takes them still erases
  // them: the source backfill and the tracker reconcile above read them at boot).
  mcpRegistry.onTombstoned = (targets) => {
    sourceProjector.erase(targets.filter((t) => t.kind === 'source').map((t) => t.id));
    if (targets.some((t) => t.kind === 'tracker')) trackerProjector.changed();
  };
  trackerProjector.changed();
  // §4.3: what a unit's knowledge reads may see — the sources its project may see (the gate's predicate) and its repos.
  const projectVisible = async (projectId: string | null, repoId: string | null = null): Promise<string[]> => {
    const repos = repoId !== null ? [repoId] : [];
    if (projectId !== null) {
      try {
        for (const m of await adapter.projectMembers(projectId)) if (m.member_kind === 'crew.repo') repos.push(m.member_ref);
      } catch {
        // An engine that cannot list members leaves the run's own repo.
      }
    }
    // DES-PM-001 §3.4: the unit's trackers (T(u), once estate holds them) and its project join the set.
    let trackers: string[] = [];
    try {
      trackers = await unitTrackerIds(dataGate.pm, (id) => trackerProjector.acknowledged(id), { projectId: projectId, repoId: repoId });
    } catch {
      trackers = [];
    }
    return visibleDeps(await dataGate.sources(), projectId, repos, (id) => sourceProjector.projectedDescriptor(id), trackers);
  };
  const unitVisible = (scope: EstateUnitScope): Promise<string[]> => projectVisible(scope.projectId, scope.repoId);
  // DES-KNOWLEDGE-DATA-001 §9.1: an app's knowledge query sees what a unit in the APP'S project sees (the same set).
  const appsKnowledgeVisible = (projectId: string): Promise<string[]> => projectVisible(projectId);
  // One project predicate for the builder, governed check, live reads and action steps.
  const appsVisibleSources = async (projectId: string | null): Promise<ReadonlySet<string>> => new Set((await dataGate.sources()).filter((s) => agentMay(s.access, s, projectId, 'see')).map((s) => s.name));
  // (DES-CATALOG-002 CS4/CS10) Each run's source pick: recorded at launch (POST /runs), read by the broker, the unit's
  // tool list and the estate relay, so a unit never reaches a registered source its job did not pick.
  // crew#1442: a run the store no longer holds keeps the pick its launch recorded (fail closed, never widened).
  const runSourcePicks = new RunSourcePicks(join(crewStateHome(), 'mcp', 'run-source-picks.json'), (runId) => runTimingIndex.recordedPickOf(runId));
  /** Every registered source and PM tracker id with its owning source's name: how the relay maps `source:<id>` to a pick. */
  const sourceOwnerNames = async (): Promise<Array<{ id: string; name: string }>> => {
    const out = (await dataGate.sources()).map((s) => ({ id: s.id, name: s.name }));
    for (const e of await dataGate.pm.entries()) {
      out.push({ id: e.id, name: e.name });
      for (const t of e.trackers) out.push({ id: t.id, name: e.name });
    }
    return out;
  };
  // DES-APPS-001 (K2a): an unreadable store file leaves Apps off (said once) rather than failing the boot.
  let appStore: AppStore | null = null;
  let appActions: AppActionStore | null = null;
  let appStages: AppStageStore | null = null;
  let conversationLineage: ConversationLineage | null = null;
  let conversationApps: ConversationApps | null = null;
  try {
    appStore = new AppStore({
      stateFile: join(crewStateHome(), APPS_STATE_FILENAME),
      appsRoot: defaultAppsRoot(),
      registry: {
        register: (name, root) => adapter.registerRepo(name, root),
        idTaken: async (id) => (await adapter.listRepos()).some((r) => r.id === id),
      },
      // (K2b) The source stage: the read policy and the per-kind source check over the connector registry,
      // so a version holding queries or actions lands when they pass (DES §9.2 step 3).
      sourceStage: new AppsSourceStage({
        registry: mcpRegistry,
        visibleSources: appsVisibleSources,
        // (DES-KNOWLEDGE-DATA-001 §9.1) A `recall` query is checked against what its app's project may see.
        knowledge: { sources: () => dataGate.sources(), visible: appsKnowledgeVisible },
        projectOf: (slug) => appStore?.projectOf(slug) ?? null,
      }),
      log: (m) => app.log.warn(m),
    });
    // (DES-APPS-001 K5) Chat turns: each message is one `apps-turn` run; its outcome lands or ends with a reason.
    const store = appStore;
    const turnService = new AppTurnService({
      engine: adapter,
      roster: async () => {
        await rosterWithStanding.ready?.();
        return benchForAppsTurn(JSON.stringify(launchRosterNaming(rosterWithStanding({ launch: true }), undefined)));
      },
      // DES-KNOWLEDGE-DATA-001 §9.3: the builder gets the app's project's knowledge package, as a chat there does.
      knowledge: new PackageKnowledge(dataGate, (m) => app.log.warn(m), {
        sources: () => dataGate.sources(),
        visible: appsKnowledgeVisible,
        // Each call bounded (the summary as a whole has its own budget): a slow estate never holds a turn's launch.
        estate: (tool, args) => callEstateTool(tool, args, { timeoutMs: 5_000 }),
        rules: () => adapter.listConformanceRules(),
      }),
      store: () => store,
      // (crew#2260) Apps turns take stand-ins like any governed launch: the person's saved consent rides the launch.
      standIns: async () => {
        if (typeof adapter.supportsStandIns !== 'function' || !adapter.supportsStandIns()) return null;
        const saved = await Promise.resolve().then(() => adapter.getSettings()).catch(() => undefined);
        const consent = consentFor(false, saved?.standInReview, 'apps turn', Date.now(), saved?.standInConsent);
        return consent === null ? {} : { consent };
      },
      // The one-seat turn never waives a configured independent requirement. The requirement class of the runtime contract
      // is not in the engine yet, so until it is the operator declares it for this daemon; anything but `floor` is read as
      // `independent` (the stricter reading); unset reads as independent, so the one-seat turn is off until `floor` is set.
      reviewRequirement: async () => reviewRequirementFromEnv(process.env),
      log: (m) => app.log.info(m),
    });
    if (typeof (adapter as { cancelRun?: unknown }).cancelRun === 'function' && typeof (adapter as { onEvent?: unknown }).onEvent === 'function') {
      appStore.turns = turnService;
      turnService.attach();
      // The engine's Tool step runs `wicked-crew apps-check`: point it at THIS crew's CLI (under `npx` there is no
      // `wicked-crew` on PATH). An operator's own setting wins.
      if ((process.env['WICKED_CREW_BIN'] ?? '').trim() === '') {
        const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
        if (existsSync(cli)) process.env['WICKED_CREW_BIN'] = cli;
      }
    }
    // A crash between an app's record and its registration is finished here, off the boot path.
    void appStore.reconcile();
    // (K2b) Grants and action records; every `running` record of an earlier process becomes `unknown` here.
    appActions = new AppActionStore(join(crewStateHome(), APPS_ACTIONS_STATE_FILENAME));
    try {
      appStages = new AppStageStore(join(crewStateHome(), APPS_STAGES_STATE_FILENAME));
    } catch (err) {
      // A damaged stage file turns staged writes off, not Apps: the real cause is logged.
      app.log.error(`[apps] ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      conversationLineage = new ConversationLineage(join(crewStateHome(), CONVERSATION_LINEAGE_FILENAME));
    } catch (err) {
      app.log.error(`[apps] ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      conversationApps = new ConversationApps(join(crewStateHome(), CONVERSATION_APPS_FILENAME));
    } catch (err) {
      app.log.error(`[apps] ${err instanceof Error ? err.message : String(err)}`);
    }
  } catch (err) {
    app.log.error(`[apps] the app store cannot be read, so Apps is off: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Like the tracker timer, descriptions refresh off the request path and stop with this daemon.
  const appsRedescriber = new AppsRedescriber({ store: () => appStore, registry: mcpRegistry, log: (m) => app.log.warn(m) });
  appsRedescriber.start();
  app.addHook('onClose', async () => appsRedescriber.close());
  const appsVerifyUnitToken = appStore !== null && CoreAdapter.estateScopeResolver() !== null
    ? appsUnitResolver((req) => {
        const resolve = CoreAdapter.estateScopeResolver();
        if (resolve === null) return Promise.reject(new Error('no resolver'));
        return resolve(req);
      }, () => adapter.sessionsDetail())
    : undefined;
  const mcpBroker = new McpBroker({
    ...(appStore !== null && appsVerifyUnitToken !== undefined ? { apps: new AppsSelfCheck(appStore, appsVerifyUnitToken, {
      visibleSources: appsVisibleSources,
    }) } : {}),
    picks: runSourcePicks,
    registry: mcpRegistry,
    // DES-CATALOG-002 §2.3: a `detect-shape` run reaches nothing (its fence is its identity).
    fence: daemonRunFence((runId) => adapter.launchedWorkflowOfRun(runId)),
    engine: options?.mcpEngineGate ?? (() => CoreAdapter.mcpEngineGate()),
    records: mcpCallRecords,
    budgetPerUnit: budgetFromEnv(),
    log: (m) => app.log.warn(m),
    gate: dataGate,
    // wicked-core#1018: `mcp:estate/<tool>`, a container seat's way to its run's estate. Each
    // landed proposal is also written to the audit trail against its run (`estate.proposal.submitted`).
    estate: new EstateRelay({
      resolver: () => CoreAdapter.estateScopeResolver(),
      repoRemote: async (repoId) => {
        const repo = (await adapter.listRepos()).find((r) => r.id === repoId);
        // Only engine-persisted identity is authoritative; a worker can change checkout origin.
        return repo?.git_url ?? null;
      },
      visible: unitVisible,
      picks: runSourcePicks,
      sourceNames: sourceOwnerNames,
      // `rules.recall`: the rules in force for the run's project, the set the rule judge reads (never the code graph).
      rules: async (projectId) => {
        if (considerations === null) throw new Error('the rule reads are not up yet');
        return considerations.inForceFor(projectId);
      },
      onProposal: (p) =>
        audit.record('estate.proposal.submitted', { id: `seat:${p.seat}`, kind: 'agent', trust: 'observer' }, {
          runId: p.runId,
          detail: { unit: p.ord, attempt: p.attempt, seat: p.seat, proposalId: p.proposalId, kindType: p.kindType, callId: p.callId },
        }),
    }),
    publish: async (record) => {
      broadcast({ type: 'mcpCallCompleted', record } as unknown as CoreEvent);
      if (engineBusDb === undefined) return;
      await emitOnBus(engineBusDb, {
        event_type: MCP_CALL_COMPLETED,
        domain: 'wicked-crew',
        subdomain: 'mcp',
        payload: record,
        producer_id: 'wicked-crew',
        idempotency_key: `${MCP_CALL_COMPLETED}:${record.spanId}`,
      });
    },
  });
  const registered = registerRoutes(
    app,
    adapter,
    gateCache,
    elicitationCache,
    {
      bus: projectBus,
      index: membershipIndex,
      log: (m) => app.log.warn(m),
      settings: projectSettings,
    },
    { audit, authMode: auth.mode, tokens: auth.tokens ?? null, ...(auth.terminals !== undefined ? { terminals: auth.terminals } : {}) },
    {
      seatHealth,
      deliveryFreeze,
      repoOrigins,
      // wicked-studio#284: the watchdog's remembered frames ride `GET /runs/:id/events`.
      stallFrames: (runId) => stallFrameIndex.framesFor(runId),
      voiceInputs,
      // DES-SYSTEM-VIEW: the watchdog's evidence of life (relay frames, busy children) for `GET /system`.
      runEvidence: (runId) => stallWatchdog.evidence(runId),
      runClockStart: (runId) => stallWatchdog.clockStart(runId),
    runReconnecting: (runId) => stallWatchdog.reconnecting(runId),
    runEvaluating: (runId) => stallWatchdog.isEvaluating(runId),
      personaVoice: (projectId) => {
        const p = personas.effective(projectId);
        return p === null ? null : voiceBlock(p.persona);
      },
      // The SAME standing accessor the seams and the adapter launch with (F-RECON-002/003).
      rosterWithStanding,
      managedSeats,
      retryIndex,
      groupIndex,
      runTimingIndex,
      guidanceIndex,
      runSkillGaps,
      chatScopes,
      chatTurns,
      chatTranscripts,
      chatHistory,
      chatAttachments,
      deliveryIndex,
      // Wave 6: the doc↔run binding (F-4R2-006) and the registered test sets (F-7R2-014).
      docRuns,
      testSets,
      // The delivery machinery built beside the index above: the started cache, and the SAME
      // probe functions it derives through — so the routes' campaign rollup shares one TTL memo
      // with the sweeper instead of re-probing on its own clock.
      deliveryCache,
      // crew#851: the routes await a pending resolution for a view in the completion window.
      deliveryResolver,
      codebaseArchives,
      worktreeExists: vacuityProbes.worktreeExists,
      worktreeIsClean: vacuityProbes.worktreeIsClean,
      runBranchIsEmpty: vacuityProbes.runBranchIsEmpty,
      canDeliver,
      errorRing,
      studioRoot,
      dropDocLedgerRows,
      evalStore,
      defaultEvalStore,
      // F-043/F-046: the bridge's bus dir and the create-time grounding store reach the proxy.
      interactiveBridgeBusDataDir: options?.interactiveBridge?.busDataDir ?? null,
      // EP-C4: the one pool, shared with the theme seam above.
      interactiveBridges,
      // EP-C2: where the checks read finds a document's recorded reviews.
      docReviewsDir,
      docGrounding,
      // DES-CHAT-ARTIFACTS-001 §5.2 (A3): chat-made documents; `create` is real only when the draft seam is armed.
      docBindings,
      docLandings,
      ...(draftSub !== null ? {
        launchBoundDraft: (spec) => {
          if (auth.mode === 'required') markDocumentRun(chatHistory, docBindings, spec, runTimingIndex);
          return draftSub.launchBound(spec);
        },
        fenceBoundDraft: draftSub.fenceBound, readBoundDraft: draftSub.readBoundDraft,
      } : {}),
      // A5: a refine is real only when the chat seam is armed AND the draft seam is (its landing watch settles every
      // proposal-bound attempt on `version.created` / `draft.conflict`; codex A5 r1).
      ...(chatSub !== null && draftSub !== null ? {
        launchBoundRefine: (spec) => {
          if (auth.mode === 'required') markDocumentRun(chatHistory, docBindings, spec, runTimingIndex);
          return chatSub.launchBound(spec);
        },
      } : {}),
      // crew#899: a chat's checkouts are brought to their upstream (when clean) before it reads them.
      freshenCheckout: (root: string) => freshenCheckout(root),
      ...(skillsRuntime !== undefined ? { skills: skillsRuntime } : {}),
      ...(skillUsage !== undefined ? { skillUsage } : {}),
      // DES-MCP-TOOLS-001 S2: the registry over `<state home>/mcp` (created on the first save).
      // Route tests drive `registerMcpRoutes` over their own registry (tests/mcp-registry.test.ts).
      mcp: mcpRegistry,
      // DES-APPS-001 (K2a): the app store (`daemon-apps.json` in the state home; repos under the apps root).
      ...(appStore !== null ? { apps: appStore, appsVisibleSources } : {}),
      // (DES-APPS-001 K5) `POST /apps/check`: the engine resolves the unit's token; crew reads which step it is.
      ...(appsVerifyUnitToken !== undefined ? { appsVerifyUnitToken } : {}),
      ...(appStore !== null && appActions !== null ? { appsActions: appActions } : {}),
      ...(appStore !== null && appStages !== null ? { appsStages: appStages } : {}),
      ...(appStore !== null && conversationLineage !== null ? { appsLineage: conversationLineage } : {}),
      ...(appStore !== null && conversationApps !== null ? { appsConversationApps: conversationApps } : {}),
      // DES-MCP-TOOLS-001 S3: the broker's call path over that registry.
      mcpBroker,
      // DES-KNOWLEDGE-DATA-001 §7: the data gate, its registry store and its read record.
      dataGate,
      // (DES-CATALOG-002 CS4) Each run's source pick, in the registered `mcp` entry (CS10's fence reads it), and the
      // folder a run's documents are staged in, outside the state home.
      runSourcePicks,
      runDocumentsRoot: runDocumentsRootDir(),
      mcpRegistryStore,
      sourceReads,
      trackerProjector,
      trackerAddresses,
      appsKnowledgeVisible,
      ...(typeof adapter.askSupported === 'function' && adapter.askSupported() ? { askServer } : {}),
      // DES-MCP-TOOLS-001 S7: the call records the usage fold reads.
      mcpCalls: mcpCallRecords,
      // wicked-core#411 / crew#497: the live state-home classification the routes report and gate on.
      stateHome: stateHomeWatch,
      repoWatch: repoWatcher,
      // A manual Retro may scope its snapshot to the project selected in the catalog.
      reviewLaunch: async (input: LaunchRunInput, projectScope?: string) => {
        await reviewService.prepareLaunch(input, {
          trigger: 'manual', scheduleId: null, projectIds: projectScope === undefined ? reviewProjects() : [projectScope],
        });
      },
      reviewLaunchRefused: (runId: string, reason: string) => reviewService.launchRefused(runId, reason),
      runLearnings,
      // The mode is read per launch (crew#2013): off leaves the brief as written, as no recall at all did.
      recallLearnings: (problem: string, repo: string | null, project: string | null) =>
        runLearningsMode() === 'off' ? Promise.resolve({ problem, recalled: 0 }) : recallLearnings(callEstateTool, problem, repo, project),
      chatLearnings: (text: string, repos: readonly string[], project: string | null) =>
        runLearningsMode() === 'off' ? Promise.resolve(null) : recallChatLearnings(callEstateTool, text, repos, project),
      // Routes that say something to the thread (a refused chat seat, F-2R2-007) emit through the
      // SAME /ws fan-out the engine's frames take.
      broadcast: (frame) => broadcast(frame),
      // ASK-C1/C2: the ask-path index the routes write and the relay reads.
      askPaths,
      // DES-CHAT-ARTIFACTS-001 §13 A2: the chat-artifacts TEST configuration (a recording stub; nothing launches).
      chatArtifactsStub: options?.chatArtifactsStub ?? process.env['WICKED_CHAT_ARTIFACTS_STUB'] === '1',
      // ASK-C1: DELETE /chats/:id on an ask path closes through the same fold an engine
      // `chatClosed` takes (scope slot, decisions, considerations, retention-aware transcript).
      closeChat: async (frame, runId, ticket) => {
        // End cancels the path's run: its retention hold goes first, so the fold drops the
        // transcript with the chat (a reused id starts empty — codex on #808 r3, 1).
        if (runId !== undefined && typeof frame.chat === 'string') {
          const retaining = chatRetained.get(frame.chat);
          retaining?.delete(runId);
          if (retaining !== undefined && retaining.size === 0) chatRetained.delete(frame.chat);
          runToChat.delete(runId);
          askRelay.forget(runId);
        }
        // The recorder settles the chat's open turns NOW — resolving the project while the index
        // still names this chat's (the id is parked `closing` until the fold below frees it), and
        // writing the transcript's decisions record before the file is dropped. A deferred close
        // could otherwise file the ended chat's words under a replacement's project and append
        // them to its transcript (codex on #808 r4, 1). The fold's own call then finds nothing.
        if (typeof frame.chat === 'string') await chatDecisionRecorder?.closed(frame.chat);
        // The id is held for this close alone (no timer, a second DELETE joined); the fold frees
        // it. Not held any more = settled elsewhere: nothing to fold (codex on #808 r5, 1+2).
        if (typeof frame.chat !== 'string' || !chatScopes.isHeld(frame.chat, ticket)) return;
        chatScopes.closeHeld(frame.chat, ticket);
        onEngineEvent(frame);
      },
      // crew#619: retain a chat's transcript for the lifetime of its promoted run.
      linkChatRun,
      // TR-W5a: the `watch.*` settings guard validates against the registry's entries.
      watchRegistry: () => watchRegistry,
      // DC-S4a: the decision ledger under the state home (registered `decisions`, fenced from
      // workers by core); facts ride the project bus (ids only). WICKED_DECISIONS picks the mode.
      decisionLedger,
      decisionsEmit: projectBus !== null ? (type, payload, key) => projectBus.emit(type, payload, key) : null,
    },
  );
  // Arm after registration: the websocket-plugin await above can yield to a sweep, whose reassign needs registered.
  // ON in the daemon, OFF under a test runner unless a test opts in (crew#287).
  if (stallWatchdogArmed) {
    stallWatchdog.start(options?.stallWatchdog?.sweepIntervalMs);
    app.addHook('onClose', async () => {
      stallWatchdog.stop();
    });
  }

  // DC-S4a §6: records whose landing a restart interrupted are re-driven, idempotently (the review
  // proposal is keyed by the decision id). Off the boot path; a failure is a logged outcome.
  chatDecisionRecorder = registered.chatRecorder;
  chatProposals = registered.chatProposals;
  considerations = registered.considerations;
  searchService = registered.search;
  decorateRun = registered.decorateRun;
  runEvalsPrepare = registered.runEvalsPrepare;
  if (registered.decisions !== null) {
    const decisionsService = registered.decisions;
    decisionsService.track(decisionsService.redrive());
  }

  // crew#1774: policy rules landed with a project NAME (not an id) apply to no run; retarget or retire them once, off
  // the boot path (OFF under a test runner, like the other boot sweeps).
  if (!(process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test')) {
    void migrateInertPolicyRules({
      adapter,
      audit,
      estateTool: callEstateTool,
      log: (m) => app.log.warn(m),
    });
  }

  // Standing orders (Studio OS behaviour 10): the store, the evaluator over THE gate decision path
  // (`registered.decideGate`), and the routes. See src/standing-orders/.
  // The durable record is the audit trail (store.ts): fold it once, here.
  const standingOrders = new StandingOrderStore(audit);
  await standingOrders.hydrate(audit, (m) => app.log.warn(m));
  standingOrderEvaluator = new StandingOrderEvaluator({
    store: standingOrders,
    decideGate: registered.decideGate,
    audit,
    runFacts: async (runId) => {
      const v = await adapter.runView(runId);
      if (v === undefined) return undefined;
      return {
        projectId: runProject(v, runId, (id) => membershipIndex.projectOf(id)),
        band: runBand(v),
        preset: runPreset(v),
        problem: v.session.problem,
        phaseOf: (ord) => v.units.find((u) => u.ord === ord)?.phase_ref ?? undefined,
        firstOrd: v.units.length === 0 ? undefined : Math.min(...v.units.map((u) => u.ord)),
        landsDoctrine: isSteeringAuthorRun(v),
      };
    },
    openGates: async () => {
      if (typeof adapter.interactionRequests !== 'function') return [];
      const rows = (await adapter.interactionRequests(undefined, 'open')) ?? [];
      return rows
        .filter((r) => r.kind === 'gate' && typeof r.ord === 'number')
        .map((r): GateFact => ({
          runId: r.session_id,
          ord: r.ord as number,
          reviewingOrd: r.reviewing_ord,
          gateKind: typeof r['gate_kind'] === 'string' ? r['gate_kind'] : '',
          prompt: r.prompt,
        }));
    },
    // Brainstorm idea 13: a plan-approval trust order re-reads the open plan gate's own band.
    planGate: async (runId) => openPlanGateRisk(await busRows(adapter.busDbPath, runId)),
    log: (m) => app.log.warn(m),
  });
  // The decided-gate history (brainstorm ideas 7 and 8): a seat's track record, and the preview
  // of what a proposed order would have done — read with the evaluator's own phase and invariant.
  registerGateHistoryRoute(app, {
    audit,
    views: () => adapter.sessionsDetail(),
    gateRows: async () =>
      typeof adapter.interactionRequests === 'function' ? ((await adapter.interactionRequests(undefined, undefined)) ?? []) : [],
    projectOf: (id) => membershipIndex.projectOf(id),
    landsDoctrine: isSteeringAuthorRun,
    runHiddenFrom: (req, runId) => plainChatRunHidden(chatRunPrivacy, runId, (req.actor ?? LOCAL_ACTOR).id),
  });
  // Program DES-POWER-MODE §8.3/§9 (spike 3): the run's working document — a wicked-interactive document of kind
  // `phase-report` — and the steering notes a person's edits of it become. Steering rides the engine's operator
  // inject only; nothing here answers a gate.
  const workingDocNotes = new PersonNotesIndex();
  // The working documents' live-run enumeration reads the run views (the engine's whole-store fold) at most once per 2 s:
  // the catch-up shares one read instead of one each (crew#944: run reads must stay fast). One run is read alone (`run`).
  let workingDocViewsRead: { at: number; views: Promise<SessionView[]> } | null = null;
  const workingDocViews = (): Promise<SessionView[]> => {
    if (workingDocViewsRead === null || Date.now() - workingDocViewsRead.at > 2_000) {
      const views = adapter.sessionsDetail();
      workingDocViewsRead = { at: Date.now(), views };
      views.catch(() => { if (workingDocViewsRead?.views === views) workingDocViewsRead = null; });
    }
    return workingDocViewsRead.views;
  };
  /** How long after start the working documents' catch-up begins (`WICKED_WORKING_DOC_CATCHUP_MS`, default 10 s). */
  const catchUpEnv = Number(process.env['WICKED_WORKING_DOC_CATCHUP_MS']);
  const WORKING_DOC_CATCH_UP_DELAY_MS = process.env['WICKED_WORKING_DOC_CATCHUP_MS'] !== undefined && Number.isFinite(catchUpEnv) && catchUpEnv >= 0 ? catchUpEnv : 10_000;
  // The start-up read of the trail for the person's answers; every document sync waits for it (never rejects).
  const workingDocNotesRead: Promise<string[]> = audit.readAll().then(
    (entries) => workingDocNotes.hydrate(entries),
    (err: unknown) => {
      app.log.warn(`[working-doc] the trail could not be read for the person's answers: ${String(err)}`);
      return workingDocNotes.hydrate([]);
    },
  );
  const workingDocs = new WorkingDocService({
    store: new WorkingDocStore({ log: (m) => app.log.warn(m) }),
    backend: bridgeBackend(interactiveBridges, (projectId) => workingDocRoot(adapter, projectSettings, projectId)),
    engine: {
      injectWorkerMessage: (runId, message, target) => adapter.injectWorkerMessage(runId, message, target),
      supportsRunContext: () => typeof adapter.supportsRunContext === 'function' && adapter.supportsRunContext(),
      // (context-doc-switch) The person's Goal, Approach and Constraints as the engine's context block.
      setRunContext: (runId, ctx) => adapter.setRunContext(runId, ctx),
    },
    run: (runId) => workingDocRunFacts(adapter, (id) => membershipIndex.projectOf(id), runId),
    // A person's answers with their words (crew's own trail: the engine's log does not say who, or why), from memory,
    // once the start-up read of the trail is in (so a line never lands ahead of an older one).
    notes: async (runId) => { await workingDocNotesRead; return workingDocNotes.of(runId); },
    // The launch time is crew's (the run-timing index, from `run.launched`); a run with none sorts oldest.
    liveRuns: async () => (await workingDocViews())
      .filter((v) => !['completed', 'cancelled', 'failed'].includes(v.session.status) && v.session.archived_at == null)
      .map((v) => ({ runId: v.session.id, createdAt: runTimingIndex.createdAtFor(v.session.id) ?? 0 })),
    changed: (runId, head) => broadcast({ type: 'workingDocChanged', session: runId, head } as unknown as Parameters<typeof broadcast>[0]),
    audit: (action, actor, runId, detail) => audit.record(action, actor as Parameters<typeof audit.record>[1], { runId, detail }),
    // The run's own log: crew writes the event-derived lines (Decisions, Open questions, Next) whether or not a tab
    // has the run open.
    events: async (runId) => (await adapter.runEvents(runId)) as unknown as CoreEvent[] | null,
    log: (m) => app.log.warn(m),
  });
  workingDocTap = (e) => workingDocs.onEvent(e);
  workingDocsReady(workingDocs);
  // (context-doc-switch) The engine's context blocks are set at once (one cheap call per live document, serial), not
  // after the slower line catch-up below: a seat spawned meanwhile would miss a block the engine does not hold yet.
  afterListen(() => { void workingDocs.contextCatchUp(); }); // crew#2225: reads documents through the bridge, so after the bind
  // A person's answer recorded in the trail (a gate note, a skip reason, guidance) brings the run's document up to date:
  // some come with no engine event at all (guidance), and a gate's is recorded after the engine's answer.
  audit.onRecord((entry) => { const runId = workingDocNotes.add(entry); if (runId !== null) workingDocs.nudge(runId); });
  // After a restart no further event may come for a run: once the person's answers are read from the trail, bring every
  // held document up to date and make the newest live runs' documents (bounded, one at a time; never rejects). Answers
  // recorded while the trail was read bring their run's document up to date too.
  // It starts a little after the daemon is up (a boot is busy enough), and never after it has closed.
  // crew#2225: the delay counts from the bind (a slow boot must not let it fire before `listen`).
  let workingDocCatchUp: ReturnType<typeof setTimeout> | null = null;
  afterListen(() => {
    workingDocCatchUp = setTimeout(() => {
      workingDocCatchUp = null;
      void workingDocNotesRead.then(async (touched) => {
        for (const runId of touched) workingDocs.nudge(runId);
        await workingDocs.catchUp();
      });
    }, WORKING_DOC_CATCH_UP_DELAY_MS);
    workingDocCatchUp.unref?.();
  });
  app.addHook('onClose', async () => { if (workingDocCatchUp !== null) clearTimeout(workingDocCatchUp); });
  registerWorkingDocRoutes(app, { service: workingDocs, exists: async (id) => (await adapter.sessions()).includes(id) });
  registerStandingOrderRoutes(app, {
    store: standingOrders,
    evaluator: standingOrderEvaluator,
    parse: seatParser({ adapter, roster: rosterWithStanding }),
  });
  // Orders hydrated from the trail act on gates ALREADY open: one sweep of the engine's open gate
  // rows at boot. It also covers any gate that opened before the evaluator existed (the live
  // subscription above reads it late-bound); every later gate arrives as a live frame.
  void standingOrderEvaluator.sweep().catch((err) => app.log.warn(`[standing-orders] boot sweep failed: ${String(err)}`));
  // crew#1497: seats read project graphs read-only; an upgrade can leave a graph its estate refuses (older schema, or
  // WAL). Each is migrated and left in DELETE mode BEFORE a run is resumed or a chat can open (codex r2 #3).
  await sweepProjectGraphsForReaders({ log: (m) => app.log.info(m) });
  // crew#471: a campaign the previous daemon left `running` is crash-resumed by the engine (its
  // node runs froze with that process) — asked once, at boot, never for a paused one.
  void resumeRunningCampaigns(adapter, (m) => app.log.warn(m));
  // crew#830: a run the previous daemon left `executing` with no worker is marked `runOrphaned` by
  // the engine at bootstrap (core#124) but never moved — resume every run whose trail ends on that
  // frame, once, and audit it as `run.resumed {via: 'boot'}`; a live run (trail continues) is untouched.
  //
  // DES-CHAT-ARTIFACTS-001 §6.2 (A3): proposal-bound runs are reconciled FIRST and skipped by that sweep. A
  // human hold stays open, with a verified draft observer if possible. Other attempts either landed while the daemon was
  // down (crew had announced it and the document's head moved past its base) or lost its seam flight in the restart:
  // its engine run is cancelled to a confirmed terminal state, `landing_failed` says "interrupted by a restart", and
  // only then are the chat and the document released and Try again offered. Never a redispatch.
  void reconcileProposalRuns()
    .catch((err: unknown) => app.log.warn(`[proposals] boot reconcile failed: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => {
      heldRunsChecked();
      void resumeOrphanedRuns(adapter, audit, DAEMON_ACTOR, (m) => app.log.warn(m), (runId) => docBindings.isBound(runId));
    });
  // crew#1960: a chat's answer run left at its turn gate by the restart can no longer be continued or closed from its
  // chat (ask paths are in memory), so it is ended once, as a chat close ends it, and audited run.cancelled {via: boot}.
  void endOrphanedAskTurns(adapter, {
    isAskPath: (runId) => runTimingIndex.isAskPath(runId),
    heldByChat: (runId) => askPaths.chatOf(runId) !== undefined,
    audit,
    actor: DAEMON_ACTOR,
    log: (m) => app.log.warn(m),
  });
  function reconcileProposalRuns(): Promise<void> {
    return reconcileBoundAttempts({
      bindings: docBindings,
      sessions: () => adapter.sessionsDetail(),
      records: (chatId) => chatHistory.messages(chatId) ?? [],
      current: (runId) => adapter.runView(runId),
      projectOf: (runId) => membershipIndex.projectOf(runId),
      ...(draftSub === null ? {} : { watchHeld: draftSub.watchHeld }),
      canRecordHeld: (b, a, actor) => draftSub !== null && (a.op !== 'refine' || chatSub !== null)
        && canRecordHeldLaunch(chatHistory, runTimingIndex, docBindings, auth.mode === 'required', b, a, actor),
      cancelRun: (runId) => adapter.cancelRun(runId),
      docVersions: (projectId, doc) => docVersionsOf(interactiveDocsRoot(projectId ?? undefined), doc),
      chatIdOf: (chatId, instance) => chatHistory.idOfInstance(chatId, instance),
      settleAccepting: (chatId, pid) => chatProposals?.settleAccepting(chatId, pid) ?? Promise.resolve(false),
      // A crash between the engine accepting the run and crew recording it: the run's chat, proposal, artifact and
      // document are recorded from the binding, as the draft seam would have.
      ensureLaunchRecord: (b, a) => {
        if (runTimingIndex.proposalOf(a.runId) !== undefined) return;
        // Filed under the chat as it is kept now; when that chat is gone, under none (never a chat that took its id since).
        recordRunLaunched(audit, runTimingIndex, DAEMON_ACTOR, a.runId, recoveredLaunchDetail(chatHistory, b, a));
      },
      hasLandingFailed: (runId) => runTimingIndex.landingFailedOf(runId) !== undefined,
      // Every attempt's document link, every boot (the ledger row of a run a crash recovered may not exist).
      linkDocument: (runId, doc) => docRuns.set(runId, doc),
      onOutcome: (ref, id, outcome) => {
        draftSub?.clearFinishedSnapshots(id);
        onBoundOutcome(ref, id, outcome);
      },
      onUnsaved: (runId) => unsavedHolds.add(runId),
      onHeldChecked: () => heldRunsChecked(),
      log: (m) => app.log.warn(m),
    });
  }

  // The UI-emittable direction of the interactive seam. Registered unconditionally (a null relay
  // answers 503, not 404) and BEFORE the static/SPA fallback below, like every other API route.
  registerInteractiveEventRoutes(app, interactiveRelay);

  // crew#741: route registration + index hydration, from the skills seam to here, is `routes`.
  bootClock.lap('routes');
  // Serve the bundled studio SPA same-origin (DES-STUDIO-SERVING-001 §3). The
  // API routes, `/ws`, and terminal WS are registered ABOVE and keep winning:
  // static uses `wildcard: false` (only serves files that physically exist),
  // and the SPA fallback below explicitly excludes `/api/` and `/ws`.
  if (existsSync(studioRoot)) {
    await app.register(fastifyStatic, {
      root: studioRoot,
      // wildcard: true (default) — uses a catch-all route that reads from disk
      // per-request via `send`. wildcard: false globs at startup and registers
      // one explicit route per file, so new hashed filenames after a deploy are
      // invisible until the daemon restarts. Explicit API/WS routes registered
      // above win over the wildcard; files that don't exist on disk 404 → SPA.
      wildcard: true,
      // We own every Cache-Control value via setHeaders (§4.3) — disable the
      // plugin's automatic header so it can't override us.
      cacheControl: false,
      // Reproducible archives normalize timestamps. Two different shells can have
      // the same size and mtime, so neither metadata validator can rule out an
      // update. Always send the small HTML shell. Hashed assets stay immutable.
      etag: false,
      lastModified: false,
      index: ['index.html'],
      // `@fastify/static` v10 hands this callback a FastifyReply; v9 handed it the raw
      // ServerResponse. That is a genuine breaking change, not a typings correction — v10's
      // index.js calls `setHeaders?.(reply, ...)` — so `res.setHeader` becomes `reply.header`.
      setHeaders: (reply, pathName) => {
        const p = pathName.replace(/\\/g, '/');
        if (p.endsWith('/index.html')) {
          // Browsers must request the document to discover the active bundle.
          reply.header('Cache-Control', 'no-cache');
          // EP-C1 (§8.2): the shell says what any frame in it may point at — crew's editors route,
          // crew's interactive proxy, blob: and data:. A self-navigating plugin can reach nothing else.
          reply.header('Content-Security-Policy', shellCsp(requestOrigin(reply.request)));
        } else if (p.includes('/assets/')) {
          // Content-addressed (hashed) assets are immutable.
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });

    // SPA deep-link fallback (§3.2): a GET that is NOT under /api/ or /ws and
    // matched no static file returns the index.html shell (200) so client-side
    // routes resolve. Everything else keeps normal 404/JSON behavior.
    app.setNotFoundHandler((req, reply) => {
      if (
        req.method === 'GET' &&
        !req.url.startsWith('/api/') &&
        !req.url.startsWith('/ws')
      ) {
        reply.header('Cache-Control', 'no-cache');
        reply.header('Content-Security-Policy', shellCsp(requestOrigin(req)));
        // `root` is dist/studio, so the shell is at 'index.html' (not
        // 'studio/index.html'): sendFile resolves relative to root.
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not found' });
    });
  } else {
    // Dev / headless run without a built bundle: degrade gracefully (§3.1).
    app.log.warn(
      `studio bundle not found at ${studioRoot} — serving API + WS only (headless)`,
    );
  }
  bootClock.lap('studio');
  app.decorate('bootStages', bootClock);

  return app;
}

export interface StartedServer {
  app: ReturnType<typeof Fastify>;
  port: number;
  host: string;
  /** crew#741: the boot's exclusive per-stage ms (`setup`, `skills`, `venv`, `routes`, `studio`, `listen`). */
  stages: BootStages;
}

/** The URL a worker on this host reaches the daemon at: a wildcard bind is reached on loopback. */
/**
 * What a run's working document needs to know about the run. crew#1775: one run as the engine holds it now, never a
 * search of a shared list of every run, which a run launched after the list was read is missing from (its document
 * would then never be made) and which costs a fold of the whole store.
 */
export async function workingDocRunFacts(
  adapter: Pick<CoreAdapter, 'runView'>,
  projectOf: (id: string) => string | undefined,
  runId: string,
): Promise<RunFacts | null> {
  const v = await adapter.runView(runId);
  if (v === undefined) return null;
  return {
    title: workingDocTitle(v.session.problem),
    problem: v.session.problem ?? '',
    projectId: runProject(v, runId, projectOf) ?? WORKING_DOC_DEFAULT_PROJECT,
    terminal: ['completed', 'cancelled', 'failed'].includes(v.session.status),
    stepOf: (ord) => workingDocStep(v.units.find((x) => x.ord === ord)),
    power: v.session.power != null,
    // The run's current plan (the engine's unit list): what a phased run's Approach says once its plan settles.
    steps: v.units.map((u) => ({ ord: u.ord, name: workingDocStep(u), seat: u.assigned_cli ?? null })),
  };
}

export function brokerUrlFor(host: string, port: number): string {
  const h = host === '0.0.0.0' || host === '' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return `http://${h.includes(':') ? `[${h}]` : h}:${port}`;
}

/** Register `run-evals` with the engine. A refusal warns and never fails the boot. */
export async function registerRunEvals(adapter: CoreAdapter, warn: (m: string) => void, runsDir: string = defaultEvalRunsDir()): Promise<boolean> {
  if (typeof (adapter as Partial<CoreAdapter>).registerWorkflow !== 'function') return false;
  try {
    await adapter.registerWorkflow(loadRunEvalsWorkflow({ node: process.execPath, runCli: RUN_EVALS_CLI, runsDir }));
    return true;
  } catch (err) {
    warn(`[evals] could not register the '${RUN_EVALS_WORKFLOW}' workflow — scheduled default evals are off: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function startServer(
  adapter: CoreAdapter,
  port = 7701,
  host = '127.0.0.1',
  options?: CreateServerOptions,
): Promise<StartedServer> {
  assertScratchBoot(host);
  // A recording's throwaway daemon an earlier run of this daemon left behind (it crashed): stopped and wiped (never from a scratch daemon itself).
  if (scratchIdentityFromEnv() === null) void import('./recording.js').then((r) => sweepScratch(r.demoRootsBesideStateHome())).catch(() => {});
  const app = await createServer(adapter, options);
  // crew#1429: staged document folders whose run the engine never took (a launch that died after staging).
  try {
    sweepStagedDocuments(runDocumentsRootDir(), new Set(await adapter.sessions()));
  } catch (err) {
    app.log.warn(`[runs] staged documents sweep skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  await app.listen({ port, host });
  const clock = app.bootStages ?? new BootStageClock();
  clock.lap('listen');
  const addr = app.server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundHost = typeof addr === 'object' && addr ? addr.address : host;
  app.log.info(`wicked-crew daemon listening on ${boundHost}:${boundPort} (boot: ${clock.describe()})`);
  // DES-MCP-TOOLS-001 S1/S3: the in-process engine hands each governed worker this URL (with its
  // `WICKED_MCP_TOKEN`) as `WICKED_CREW_URL`, so the garden shim reaches THIS daemon's broker. The
  // engine reads the daemon's own env at every spawn; a daemon that never listened hands none.
  process.env['WICKED_CREW_URL'] = brokerUrlFor(boundHost, boundPort);
  return { app, port: boundPort, host: boundHost, stages: clock.snapshot() };
}

/**
 * (DES-CATALOG-002 CS4) Where a run's documents are staged: `WICKED_RUN_DOCS_DIR` when set; for the default state home
 * `~/.wicked/run-documents`; for any other `<state home>-run-documents`. Never inside the state home: core's Read fence
 * denies every state-home entry to workers, and an unregistered entry there refuses every launch (the demo-root rule,
 * `api/recording.ts` `demoRootDir`).
 */
export function runDocumentsRootDir(): string {
  if (process.env.WICKED_RUN_DOCS_DIR) return process.env.WICKED_RUN_DOCS_DIR;
  if (isDefaultStateHome()) return join(process.env.HOME ?? process.env.USERPROFILE ?? '/tmp', '.wicked', 'run-documents');
  return `${crewStateHome()}-run-documents`;
}
