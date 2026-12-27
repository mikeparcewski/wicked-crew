import { RuleChangedError, ruleRevision } from '../governance/rule-revision.js';
import { registerRedeliverRoutes, type CheckRunTree, type RedeliverExec } from './redeliver.js';
import type { GhExec } from '../core/deliver.js';
import { REVIEW_WORKFLOW } from '../insights/workflow.js';
import { runUsageCost, type LooseEvent, type RunUsageCost } from '../insights/run-facts.js';
import { NoIndependentReviewer } from '../insights/review-service.js';
import { appsRuntimeDir, appsServerArtifact, containerEngineKnown } from '../apps/publish/artifacts.js';
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { busSeamsOffWarning, busUnavailableWarning } from '../core/bus-notice.js';
import { vaultBinWarning, vaultDiagnostics } from '../core/vault-bin.js';
import { PlanSchema, toLaunchPlan } from './plan-schema.js';
import type { RecordedStallFrame } from './stall-frame-index.js';
import { record, z } from '../zod.js';
import {
  listRequirements,
  listRequirementsRead,
  getRequirement,
  patchRequirement,
  retireRequirement,
  readRequirementsGraph,
  REQUIREMENTS_NOT_GENERATED,
  forgetRequirementsReads,
} from './requirements.js';
import { DOMAIN_EXTRACTION_WORKFLOW, domainScopeJsonOf, domainScopeOfWords, rulingAnswerOf, rulingRequestOf } from './domain-model.js';
import { scopeCardFor } from './domain-scope.js';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { readFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { videoPalette } from '../appearance/video-palette.js';
import { CampaignsUnsupportedError, ChatUnsupportedError, CoreAdapter, DomainRulingUnsupportedError, MaintenanceDrainError, RepoSeatBaseUnsupportedError, RepoUnregisterUnsupportedError, TERMINAL_RUN_STATUSES, ElicitationUnsupportedError, GovernanceReplayUnsupportedError, PlanGateNoteUnsupportedError, PlanLaunchUnsupportedError, SteeringUnsupportedError, addonSupportsCommitBase, addonSupportsDomainScope, addonSupportsHelperGates, addonSupportsQeOverride, addonSupportsReducedAssurance, addonSupportsRigorProfiles, humanGatePhaseIds, readNewWorkSeats, settingsFilePath, type RunViewsSnapshot } from '../core/adapter.js';
import { codeGraphBuilt, codeGraphDb, confirmedMissingGraph, codeGraphErrorStatus, repoFolderMissing, repoFolderMissingBody, TeamGraphUnsupportedError, type TeamGraphProbe } from '../core/repoPaths.js';
import type {
  ConformanceRule,
  CodeGraphData,
  AcpCliDiagnostics,
  ChatAttachment,
  ChatContextBinding,
  CoreEvent,
  DiagnosticsSeatGovernanceEntry,
  RecordedEvent,
  RepoEntry,
  RepoFinding,
  SystemInfraRow,
} from '../core/types.js';
import { resolveCursorUnit } from '../core/cursor.js';
import { HISTORY_UNREADABLE, historyUnreadableBody, lastIndexOf, lostAfter, lostFrom, readRunHistory, RunHistoryLost, RunHistoryUnreadable, wholeFrom } from '../core/run-history.js';
import type { InteractionRequest, Preset, SharedChangedFrame, WorkflowCatalogResponse } from '../core/types.js';

/** Create `dir` (private) when missing and answer it — a read root must exist when a run launches. */
function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** DES-CHAT-ARTIFACTS-001 §5.1: the chat's `open/` and `context/` read roots, made and proven real beneath its scratch
 *  root, as the seat sees them; none where the platform cannot open beneath a root, or when they cannot be made. */
function turnReadRoots(scratchRoot: string): string[] {
  if (!beneathSupported()) return [];
  const real = seatPathOf(scratchRoot);
  const roots: string[] = [];
  try {
    ensureRealDir(contextReadRoots(scratchRoot).open);
    ensureRealDir(contextReadRoots(scratchRoot).context);
    roots.push(join(real, 'open'), join(real, 'context'));
  } catch {
    // no artifact copies or run briefs this run; the requirements maps are tried on their own
  }
  // crew#1412: the requirements maps each message hands the seats (`chat-requirements.ts`). Each folder on its own
  // (codex r1/r2): one that cannot be made costs only what it holds, never the other roots.
  try {
    ensureRealDir(join(scratchRoot, REQUIREMENTS_MAP_DIR));
    roots.push(join(real, REQUIREMENTS_MAP_DIR));
  } catch {
    // the maps' own publication reports it
  }
  return roots;
}

/** {@link registerRoutes}'s one reading of a run's open gate rows (see `recordedOpenGate`). */
type RecordedOpenGate =
  | { state: 'none' }
  | { state: 'ambiguous'; ords: number[] }
  | { state: 'open'; ord: number; row: InteractionRequest; gateKind: string | undefined };
import { GateReadTimer, untimed, type TimePart } from './gate-timing.js';
import { SharedGateReads } from './gate-actions-shared.js';
import { detectRefusal, gateSeqOf, isOpenGate, offeredChoices, replayOpenGate, type GateCache, type GateRead, type GateResolution } from './gate-cache.js';
import type { ElicitationCache } from './elicitation-cache.js';
import { acceptanceRequirementOf, buildAcceptanceView, explainSuiteLedger, readAcceptanceLedger } from '../qe/acceptance.js';
import { runQeLedgerRoot, type EngineBoundVerdict } from '../qe/ledger.js';
import { runIdentityOf, wireIdentity } from '../core/run-identity.js';
import { buildWorkflowCatalog, type CatalogRun } from '../workflow-catalog/build.js';
import { buildEvidenceBundle, coreUnitId, evidenceFilename } from './evidence.js';
import { attemptUnavailableReason, attributeStored, engineAttemptReason, capturedAttempts, outputUnavailableReason, resolveUnit, storedAttempt, unitKeysFor } from './unit-output.js';
import type {
  ApproveProposalResponse,
  EditMemoryResponse,
  LaunchRunInput,
  ListMemoriesResponse,
  ListProposalsResponse,
  CheckSeatImagesResponse,
  RebuildSeatImagesResponse,
  SystemRestartResponse,
  ClusterInstallResponse,
  ClusterSetupOptions,
  ResolveRunResponse,
  MemoryCoverageResponse,
  MemoryItem,
  PolicyLandingResult,
  PolicyReach,
  RejectProposalResponse,
  RetireMemoryResponse,
  RetireMemoryItemResponse,
  UnretireMemoryResponse,
  ForgetKnowledgeResponse,
  QeAcceptanceCheck,
  SessionStatus,
  SessionView,
  WorkUnit,
} from '../core/types.js';
import { execCapped, ExecOutputTooLarge } from '../core/exec.js';
import { callEstateTool, EstateMcpError, EstateStartupTimeout, ESTATE_INSTALL_HINT, memoryStoreInfo, resolveMemoryDbPath } from '../core/estate-mcp-client.js';
import { NO_LEARNINGS_WORKFLOWS, type RunLearningsService } from '../learnings/service.js';
import { APPROVED_MEMORY_PREFIX } from '../learnings/recall.js';
import { REPLACES_KEY, refuseStaleReplacement, replacesOf } from '../learnings/replacement-lineage.js';
import { matchRulesForJob, stripRulesBrief, withRulesBrief } from '../decisions/rules-brief.js';
import { SeatHealthTracker } from './seat-health.js';
import { applyWorkerConfigRoot, signedInHeuristic } from './seat-signin.js';
import { isCouncilSize, isCouncilStaggerMs } from '../core/council-settings.js';
import { ADVANCED_ENV_KEYS, applyEnvSettings, envSettingProblem, isAdvancedEnvKey, isEnvSettingKey, pinnedEnvSettings } from '../core/env-settings.js';
import { defaultLaunchRoster, markOptIn } from '../core/opt-in-seats.js';
import { chatSeatAdmission, homeless, type StandingSeat } from './seat-standing.js';
import {
  seatGovernanceDiagnostics,
  seatGovernanceWarnings,
  type DiagnosticSeatInput,
  type GovernanceSeatInput,
  type SeatGovernanceDiagnostic,
} from './seat-governance.js';
import { seatWorkDefaultNow } from './seat-work-default.js';
import { ROSTER_REFRESH_WAIT_MS, rosterWithStandingFactory, type RosterWithStanding } from './roster-standing.js';
import {
  SeatContainerStatus, isContainerLoginCli, isContainerSeatFloor, isHostSeatFloor, registerSeatContainerLoginRoutes, seatLoginDepsFor, type ExecLike, type SeatLoginDeps,
} from './seat-container-login.js';
import { ChatTurnIndex, chatTurnBudgetSecs } from './chat-turns.js';
import { CHAT_ADVISORIES_FILENAME, ChatAdvisories, registerChatAdvisories } from './chat-advisories.js';
import { PACKET_MAX_BYTES, TAIL_MAX, buildPacket, packetForPointed, withCompletedAnswer, recordedConversation, verifyAnswerQuote, type AnswerSource } from './chat-handoff-packet.js';
import { CHAT_LEAD_CHANGES_FILENAME, ChatLeadChanges, type LeadAssignment } from './chat-lead-changes.js';
import { chatModelId, chatModelInvocation } from './chat-model.js';
import { registerManagedSeatRoutes, type ManagedSeats } from './managed-seats.js';
import { modelCatalogClis, readModelCatalog, readStandInReviewModels } from './model-catalog.js';
import type { ChatRepoRoot, ChatTranscriptStore } from './chat-transcripts.js';
import {
  CHAT_ID,
  chatJobTurnLines,
  chatMakeDigest,
  ChatScopeIndex,
  chatScopeDeps,
  chatScopeStatement,
  type DaemonGrounding,
  prepareChatScratch,
  removeChatScratch,
  namedKindRefusal,
  resolveChatScope,
  type ChatSeatRefusal,
  type ChatScopeRequest,
} from './chat-scope.js';
import { buildRequirementsMaps, publishRequirementsMaps, REQUIREMENTS_MAP_DIR } from './chat-requirements.js';
import { AskPathIndex, isAskTurn, isLeadChangeCheckpoint } from './ask-paths.js';
import { capabilityGuides, type ResolvedGuide } from '../skills/capabilities.js';
import { INFRASTRUCTURE, infrastructureBrief, withGuidance, chatTurnStep, resolveChatWorkflow, servedChatWorkflows, WORKFLOW_AUTHOR, workflowBrief, writeCapableStep, type ChatWorkflow } from './chat-workflow.js';
import { reassignRefusedSeats } from '../core/reassign-refusal.js';
import { allowedRootsFor, isInsideRoot, mayBeInsideRoot, openWithSystemDefault, relativeUnder } from './open-path.js';
import {
  InvalidDiffBaseError,
  MERGE_BASE_LITERAL,
  NotARegularFileError,
  UnresolvableDiffBaseError,
  branchDiff,
  branchFileCapped,
  isGitStopped,
  isPlainRef,
  readFileCapped,
  worktreeDiff,
} from './run-files.js';
import { DocRunIndex } from '../interactive/doc-run-index.js';
import { listInteractiveDocs } from '../interactive/docs-index.js';
import { SearchService, registerSearchRoutes } from './search-routes.js';
import { RepoOrigins } from './repo-origins.js';
import { originOf } from '../core/repo-origin.js';
import type { FreshenCheckout } from './chat-freshness.js';
import { TestSetIndex } from '../qe/test-sets.js';
import { estateExe, parseEstateTotals, projectGraphRefreshDiagnostics, readBlastRadiusPages, resolveProjectGraphBinding } from '../projects/graph.js';
import { attachRepoToProject, createProjectRecorded, registerProjectRoutes, type ProjectRoutesDeps } from '../projects/routes.js';
import { registerProjectAggregateRoutes } from './project-aggregates.js';
import { composeLaunch, composePreflight, registerProductRoutes, requirementsMapEvidence } from './product.js';
import { registerProductPublishRoutes } from './product-publish.js';
import { buildWorkflowCatalogV2, jobCard, parseCommand, resolveOption, supportsHelperGateChoice } from '../workflow-catalog/build-v2.js';
import { DEFAULT_PROJECT_ID } from '../projects/default-project.js';
import { DETECT_MAX_CHARS, DETECT_TIMEOUT_MS, DetectService, shadowCheck } from '../workflow-catalog/detect-service.js';
import { checkLaunchShape, LaunchShapeSchema, launchShapeOf, servedFor, withBriefLines, type LaunchTarget, type ShapeReads } from '../workflow-catalog/shape.js';
import { registerPresetRoutes } from '../presets/routes.js';
import { busRows, openPlanGateRev, registerTeamRoutes, workPlanAccepted } from '../team/routes.js';
import { registerCampaignRoutes } from '../campaigns/routes.js';
import { registerGovernanceWikiRoutes } from './governance-wiki.js';
import {
  DEFAULT_STEERING_TYPE,
  STEERING_TYPE_VALUES,
  STEERING_TYPES,
  registerGovernanceSteeringRoutes,
} from './governance-steering.js';
import { atProposeGate, draftedSteeringRules, isSteeringAuthorRun, landSteeringProposal, proposeUnitOf, type SteeringProposalSnapshot } from './steering-landing.js';
import { inventoryComplete, parseInventoryClaims, type InventoryClaim } from '../core/inventory-claim.js';
import type { DomainRulingBody, DomainScopeCard, GateAction, LaunchPreviewPosture, LaunchPreviewResponse, MaintenanceRequest, RejudgeOffer, RunInventoryResponse, RunLearningsResponse, SeatLeftOut, SeatRecordResponse, SetRepoSeatBaseRequest, SkipQeOffer, UnregisterRepoResponse } from 'wicked-crew-api-types';
import { ApproveEditSchema, approveEdited, captureLaunchRoots, editInFlight, FileProposalSchema, registerCaptureRoutes } from './capture.js';
import { registerTestingRoutes } from './testing.js';
import { registerDefaultEvalRoutes, runAndRecord, type DefaultEvalDeps } from '../evals/routes.js';
import { prepareRunEvalsLaunch, RUN_EVALS_WORKFLOW, runEvalsScopeOf, type RunEvalsScope } from '../evals/workflow.js';
import { DOMAIN_MAPPING } from '../projects/repo-watch.js';
import { defaultReplaySet } from '../evals/replay.js';
import type { DefaultEvalStore } from '../evals/store.js';
import type { DecisionLike, EventLike, RunLike } from '../evals/capture.js';
import { gardenRootFor } from '../learn/scheduler.js';
import { agentMay } from '../knowledge/gate/access.js';
import { DEMO_PRESETS, demoLaunch, demoLaunchRoots, registerDemoDocumentRoute, registerDemoRoutes, registerWalkthroughRoutes, walkthroughAcceptance, type DemoRouteDeps } from './recording.js';
import { projectDocsRoot } from '../interactive/project-root.js';
import { registerSkillsRoutes } from './skills.js';
import type { SkillUsageRecorder } from '../skills/usage.js';
import { registerSourceRoutes } from '../sources/routes.js';
import { seatTurn } from '../standing-orders/parse.js';
import { registerMcpRoutes } from './mcp.js';
import { registerLocalModelsRoutes } from './local-models.js';
import { registerAuthTokenRoutes } from './auth-tokens.js';
import { localModelDefault, LocalModelsStore } from '../local-models/store.js';
import { platformSecretStore } from '../mcp/secrets.js';
import { chatKnowledgeFor, chatMcpToolsFor } from './chat-mcp.js';
import type { AskServer } from '../mcp/ask-server.js';
import type { McpBroker } from '../mcp/broker.js';
import type { DataGate } from '../knowledge/gate/gate.js';
import type { SourceReadLog } from '../knowledge/gate/record.js';
import { registerGateRoutes } from '../knowledge/gate/routes.js';
import { registerShapeRoutes } from '../knowledge/shapes/routes.js';
import type { AppKnowledgeDeps } from '../apps/exec/recall.js';
import { STATEMENT_DEADLINE_MS } from '../sources/drivers/types.js';
import type { McpRegistryStore } from '../mcp/registry-store.js';
import type { McpCallRecordSource } from '../mcp/call-records.js';
import { McpPolicies } from '../mcp/policies.js';
import type { McpRegistry } from '../mcp/registry.js';
import { disabledSkillsHealth, type SkillsRuntime } from '../skills/runtime.js';
import { withPhaseSkillGaps, type RunSkillGapIndex } from '../skills/phase-skill-gaps.js';
import {
  STATE_HOME_BLOCKER_CODE,
  STATE_HOME_REMEDY,
  isEngineStateHomeRefusal,
  stateHomeBlockerBody,
  type StateHomeWatch,
} from '../projects/state-home-preflight.js';
import { BASE_SKILL_POLICIES, BASE_SKILL_REF_SHAPE, baseSkillRemedy } from '../skills/base-skill.js';
import { REQUIRED_GARDEN_VERSION } from '../skills/plugin-source.js';
import type { EvalRunStore } from './eval-store.js';
import { isSeatKeyList } from '../core/job-seats.js';
import { APPS_PUBLISH_MIN_OTHERS, benchUnverifiedForApps, benchUnverifiedSeats, engineRosterJson, hasUnverifiedSeat, noEligibleSeatBody, parseNoEligibleSeat, toEngineSeat } from '../core/engine-roster.js';
import { launchAssuranceNotice, readJudgeCoverage } from '../core/assurance.js';
import { USE_STAND_INS_ACTION, consentFor, isStandInReview, noStandInsWhy, preflightRefusal, readPreflight, settingConsent } from '../core/stand-in.js';
import { launchPosture, type PostureFacts } from '../core/launch-posture.js';
import { launchRequiresQe, mayRequireQe, qeAcceptanceMode, qeSettingSkipReason } from '../core/qe-acceptance-setting.js';
import {
  aggregateReceipt,
  postHocDeliveryAssurance,
  qeAcceptanceFromView,
  qeAcceptanceRefusal,
  QE_ACCEPTANCE_REQUIRED_CODE,
  receiptOf,
  qeAcceptanceNotRequired,
  qeDecisionBypasses,
  qeDecisionOf,
  qeAcceptanceSkippedAtGate,
  unreadableQeAcceptance,
} from './delivery-assurance.js';
import { ProjectSettingsStore } from '../projects/settings.js';
import type { WatchRegistry } from '../watch/registry.js';
import { isHumanOperator } from './watch-routes.js';
import { consentRefusal, hostProgramRefusal, openGateKind, planProgramRefusal, rosterForActor } from './host-program.js';
import type { DeliverReportFact } from '../core/deliver-text.js';
import { boundOrigin, InteractiveBridgePool } from '../interactive/bridge-pool.js';
import { defaultInteractiveRoot } from '../interactive/bridge-root.js';
import {
  composeDeliverText,
  configuredPublicOrigin,
  extractFollowUps,
  factsFromRun,
  reportsFromOutputs,
  FOLLOW_UPS_MAX,
  framedDeliverText,
  runUrlFor,
} from '../core/deliver-text.js';
import {
  deliverAuthorOf,
  deliverIdentityFor,
  defaultAdoHelperExec,
  defaultGhExec,
  defaultGlabExec,
  deliverRepoFor,
  deliverTargetView,
  isGitHubLogin,
  pinnedGhExec,
  pinnedGitExec,
  pushIdentityOf,
  readDeliverOriginUrl,
  resolvePullRequest as resolvePullRequestViaGh,
  unverifiedTreesFrom,
  type PullRequestResolution,
} from '../core/deliver.js';
import { deliverCredentialsProbe, missingCredentialsIn, type AdoConnection } from '../core/deliver-credentials.js';
import { adoDeliverConnection } from '../core/ado-connection.js';
import { repoAccessCheck, type ViewExecs } from '../core/deliver-adapters.js';
import { forgeHostsFrom, type ForgeHost } from '../core/providers.js';
import { codebaseArchiveUrl, type CodebaseArchive, type CodebaseArchiveStore } from './codebase-archive.js';
import { projectRepoCandidates, type DocGroundingStore } from '../interactive/doc-grounding.js';
import {
  artifactStatus,
  beneathSupported,
  buildTurnContext,
  chatMount,
  ChatMessageContextSchema,
  contextReadRoots,
  ensureRealDir,
  sha256Hex,
  parseArtifactRef,
  readGroundingBeneath,
  seatPathOf,
  UNFILED_MOUNT,
  type ChatContextDeps,
} from './chat-context.js';
import { neverReachedBridge, scrubBridgeKey, scrubWithRetries } from '../interactive/bridge-credential.js';
import { createDocInProcess, registerInteractiveProxy } from '../interactive/proxy-routes.js';
import { CreateLauncher } from '../interactive/proposal-create.js';
import { ThemeLauncher } from './proposal-theme.js';
import { CHAT_GIT_PROTOCOLS, OnboardLauncher, probeGitUrl, withoutCredentials } from './proposal-onboard.js';
import { CutLauncher } from './proposal-cut.js';
import type { CutBridgeCall } from './cut-read.js';
import { RefineLauncher } from '../interactive/proposal-refine.js';
import { lineageSteps, protectedEdits } from '../interactive/protected-edits.js';
import type { DocBindingStore } from '../interactive/doc-binding.js';
import type { LandingRecordStore } from '../interactive/landing-record.js';
import type { BoundDraft } from '../interactive/draft-events.js';
import type { BoundRefine } from '../interactive/chat-events.js';
import { buildRunBrief } from './run-brief.js';
import { followUpBlock } from './followup-block.js';
import { readBeneath } from './beneath.js';

/** A context brief copied into a document's packet, at most (the packet's per-file cap). */
const BRIEF_COPY_MAX = 512 * 1024;
import { registerInteractiveDocDelete } from '../interactive/doc-delete-routes.js';
import { registerInteractiveDocChecks } from '../interactive/doc-checks-routes.js';
import { crewStateHome, stateHomeOfDb, wickedWorkRoot } from '../projects/state-home.js';
import { DiscoveredModelCatalog } from '../interactive/model-catalog.js';
import { AuthorModelStore, oneSeatClisJson, planSameSeatCheck, type SeatRecord } from '../interactive/review-models.js';
import { chatStartStandIns, demoShowOf, factsOf, inputLines, jobInputsOfProposal, jobLaunchCommon, jobLaunchRoster, jobRevisionLaunch, personPid, requestDigest, SELF_SEATED, type JobFacts } from './chat-jobs.js';
import { DocumentsRefused, documentsClause, RUN_DOCS_TOKENS_MAX, removeStagedDocuments, stagedDocumentsRemoved, stagedDocumentsOf, stageRunDocuments, type StagedDocuments } from './run-documents.js';
import { checkSourcePick, projectSources, RUN_SOURCES_MAX, runSourcesDeps, type RunSourcePicks, webScopeReason } from './run-sources.js';
import { CATALOG_V2_CARDS } from '../workflow-catalog/catalog-data-v2.js';
import { CHAT_ENDED, LaunchRefusal, ChatProposals, LaunchOnceRegistry, liveInRuns, proposalRunId, RecordingStubDispatcher, RevisionEditsSchema, PersonRevisionEditsSchema, runCostFromEvents } from './chat-proposals.js';
import { CATALOG_SEEDS } from '../workflow-catalog/catalog-data.js';
import { registerInteractiveDocList } from '../interactive/doc-list-routes.js';
import { REVIEWS_DIRNAME } from '../interactive/review-ledger.js';
import type { DocLedgerSweep } from '../interactive/doc-ledger-sweep.js';
import { MembershipIndex } from '../projects/membership-index.js';
import { MEMBERSHIP_ATTACHED, membershipAttachedKey } from '../projects/events.js';
import { resolveLinkedIssues, stripLinkedIssues, type LinkedIssue, type LinkedIssuesResult } from '../core/linked-issues.js';
import { mayAttachRepo, reRegisterRefusal } from '../projects/repo-guard.js';
import type { PmLinkedIssueReader } from '../core/linked-issues.js';
import type { RunAddress, TrackerAddresses } from '../knowledge/trackers/addresses.js';
import { registerTrackerActionRoutes } from '../knowledge/trackers/actions.js';
import { pmRegistered, readPmIssues } from '../knowledge/trackers/issues.js';
import type { TrackerProjector } from '../knowledge/trackers/projector.js';
import { gitlabTokenPrefixes } from '../knowledge/trackers/profiles/gitlab.js';
import { registerTrackerRoutes } from '../knowledge/trackers/routes.js';
import { AuditLog } from './audit.js';
import { auditFor } from './audit-view.js';
import { ProposalDecisionIndex, recordProposalDecision } from './proposal-decisions.js';
import {
  AcpFoldCache,
  EngineVersionCache,
  FloorCacheCache,
  eventsDirOf,
  installedPackageVersion,
  hostSandboxLauncher,
  seatRosterFile,
  listStoreFiles,
  readStudioBundleVersion,
  type ErrorRing,
} from './diagnostics.js';
import { DiskStoreCache, readDiskStores } from './disk-stores.js';
import { GovernanceDiagnostics } from './governance-health.js';
import { ATTACHMENT_LIMITS, ATTACHMENT_MAX_MESSAGE_BYTES, AttachmentError, ChatAttachmentStore, attachmentWire, attachmentsBlock, boundaryOf, parseMultipart, stageForSeat } from './chat-attachments.js';
import { chatHiddenFrom, frameHiddenFrom, plainChatRunHidden, type ChatRunPrivacyDeps } from './chat-run-privacy.js';
import { CHAT_HISTORY_MAX_LIMIT, ChatHistoryStore, SeedRequestStore, decodeCursor } from './chat-history.js';
import {
  PROBE_TIMEOUT_MS,
  SYSTEM_BUDGET_MS,
  SYSTEM_STATS_DAYS,
  SYSTEM_STATS_TTL_MS,
  WeekFoldCache,
  weekFoldPendingNote,
  assembleSnapshot,
  buildNeeds,
  buildClis,
  buildGovernance,
  diskRow,
  estateReadonlyCall,
  infraRow,
  judgeGaps,
  livenessThresholds,
  loadRow,
  probeBroker,
  probeBus,
  probeEstate,
  probeInteractive,
  probeVault,
  powerWaitOf,
  readBridgeLockAsync,
  readWeek,
  runLiveness,
  settleWithin,
  skillsRow,
  sortRuns,
  stateHomeRow,
  reposRow,
  unfinished,
  type ExecLike as SystemExecLike,
  type GovernanceInput,
  type OpenGateLike,
  type RosterSeatLike,
  type RunEvidence,
} from './system-snapshot.js';
import { CLUSTER_TIMEOUT_MS, RANCHER_CONTEXT, ClusterStatusReader, clusterDiagnostics, clusterRows } from './cluster-status.js';
import { deliveryRow, readDeliveryReadiness } from '../setup/delivery-readiness.js';
import { idleClis, probeSeatImages, SeatImageRebuilder, seatImageStatusVia, type SeatImageStatus } from './seat-images.js';
import { RunCostCache } from './needs.js';
import { auditTeamDbSpec, classifyEstateStore, governanceStoreFix, isUrlSpec, legacyHomeOutboxPath } from '../core/governance-store.js';
import { UsageError, replayOutboxInto } from '../cli/governance.js';
import { TEAM_KIND_BY_NAME, type TeamKindName } from '../team/shipper.js';
import { classifyTeamAuditError } from './team-audit-errors.js';
import { POISON_AFTER, createStoreDrain } from './governance-drain.js';
import { createGovernanceAutoDrain } from './governance-autodrain.js';
import { DEFAULT_DAEMON_PORT } from '../cli/port.js';
import type { ServicePlatform } from '../cli/service.js';
import { ClusterInstaller, detectSupervisor, manualRestartHelp, restartHook, validContext, type SupervisorKind } from './system-actions.js';
import { ClusterSetup, MacCheckDeclined, MacPromptLimited, inspectBody, reviewReference, setupBody, setupEnvironment } from './cluster-setup.js';
import { SCRATCH_ENV_ID, scratchInstallDockerHost } from './scratch-daemon.js';
import { startOnLoginStatus } from './start-on-login.js';
import { foldDeadletters } from './governance-health.js';
import { RetryIndex } from './retry-index.js';
import { SEAT_RECORD_DEFAULT_DAYS, SEAT_RECORD_MAX_DAYS, seatRecord } from './seat-record.js';
import { runJobTitle } from './job-title.js';
import { DeliveryFreeze, frozenRefusal, isDeliverUnit, registerDeliveryFreezeRoutes } from './delivery-freeze.js';
import { VoiceService, defaultVoiceDir } from '../voice/service.js';
import { TtsService } from '../voice/tts.js';
import { VoiceDashboardStore } from '../voice/dashboard.js';
import { registerVoiceRoutes } from '../voice/routes.js';
import { DeskSnoozes, holdSnoozed, registerDeskSnoozeRoutes } from './desk-snoozes.js';
import { VoiceInjectInputs } from '../voice/inject-input.js';
import { GroupIndex } from './group-index.js';
import { RunTimingIndex, recordRunLaunched } from './run-timing-index.js';
import { GuidanceIndex } from './guidance-index.js';
import {
  DELIVER_REQUESTED_ACTION,
  DeliveryIndex,
  gitRunBranchIsEmpty,
  gitWorktreeIsClean,
  isDeliverConflictStranded,
  deliveryRecordFrom,
  readDeliveredCommit,
  deliverUnitOf,
  pushedState,
  canDeliverResolver,
  FREE_TEXT_NOTICE,
  freeTextOutcome,
  type DeliveryState,
  type VacuityProbes,
  type DeliveryResolver,
} from './delivery-index.js';
import { deliverTextAllowed, postHocDeliverText } from '../core/deliver-grants.js';
import { REVIEW_CHANGE_WORKFLOW, reviewChangeExclusion, type ReviewChangeDeps } from './review-change.js';
import { noStandInsKind } from './stand-in-scope.js';
import { rosterWithout } from '../interactive/review-events.js';
import { leftOutWords, loginKey, oneSeatPerLoginJson, programOf, sameCliKeys, unknownCliAuthors } from '../core/seat-login.js';
import { DeliveryDerivationCache } from './delivery-cache.js';
import {
  gitReprovisionWorktree,
  runDeliverScript,
  type DeliverExec,
  type DeliverScriptResult,
  type WorktreeReprovisioner,
} from './post-hoc-deliver.js';
import { LOCAL_ACTOR, TerminalAccess, type AuthMode, trustAtLeast, viewOf } from './auth.js';
// Re-exported so existing `import { API_PREFIX } from './routes.js'` callers keep working; the
// value lives in the leaf module api-prefix.ts to keep unit-output.ts out of this file's cycle.
export { API_PREFIX } from './api-prefix.js';

import { API_PREFIX } from './api-prefix.js';
import { landPolicyRule, policyProposalToRule, withdrawLandedRule } from './policy-landing.js';
import { DecisionLedger } from '../decisions/ledger.js';
import { DecisionError, DecisionService } from '../decisions/land.js';
import { decisionVisibleTo } from '../decisions/visibility.js';
import { announcingEstate } from './shared-changes.js';
import { ingestDecision } from '../decisions/ingest.js';
import { registerDecisionRoutes } from '../decisions/routes.js';
import { ChatDecisionRecorder } from '../decisions/chat-recorder.js';
import { ConsiderationService } from '../decisions/consider.js';
import { engineConformance, gardenPackCheck, type ConformanceRunner, type PackCheckRunner } from '../editors/pack-install.js';
import { sharedConformanceProvisioner, conformanceRuntimeReady, conformanceRuntimeRoot, conformanceVenvDir, editorPluginLaunchListener, venvPython } from '../editors/conformance-runtime.js';
import { EditorRegistry } from '../editors/registry.js';
import { packSkillsPort } from '../editors/pack-extras.js';
import { registerEditorRoutes } from '../editors/routes.js';
import { seatTokenClear, unitTokenProbe, type UnitTokenProbe } from './seat-token.js';
import { broadcast } from '../events/bus.js';
import type { AppActionStore } from '../apps/actions/store.js';
import { AppWritePath } from '../apps/actions/write-path.js';
import { actionFactsOf, AppStageService, type AppStageStore, type StageReviewInput, stageApplyOver, writeReviewRequirementFromEnv } from '../apps/actions/stages.js';
import { RunStageReviewer, receiptFromView, type ReviewEngine } from '../apps/actions/stage-reviewer.js';
import type { ConversationLineage } from '../apps/actions/lineage.js';
import type { ConversationApps } from '../apps/actions/conversation-apps.js';
import { AppExecutor } from '../apps/exec/executor.js';
import { localViewerOf, type Viewer } from '../apps/exec/viewer.js';
import type { Actor, Actor as AppsActor } from '../core/types.js';
import { registerAppRoutes } from '../apps/routes.js';
import { AppStoreError, type AppStore } from '../apps/store.js';
import { registerMcpInspectRoutes } from '../mcp-inspect/routes.js';
import { daemonRunFence, fencedRunId } from '../mcp/run-fence.js';
import { discoverLivePlugin } from '../skills/plugin-source.js';
import { onboardFailure, readRepoPath, registerFailure } from './repo-input.js';
import type { DecisionBusEmit } from '../decisions/events.js';
import { resolveDecisionsMode, type DecisionsMode } from '../decisions/types.js';

const V = API_PREFIX;

/** How long `GET /health` waits on the engine's actor before answering `ping: "busy"` (crew#471). */
export const HEALTH_PING_WAIT_MS = 1_000;
/** `HealthResponse.ping` while the engine's actor is occupied: the daemon serves, the engine is busy. */
export const ENGINE_BUSY_PING = 'busy';

// Daemon version reported by /health — read from package.json so it never drifts
// from the shipped version across releases. Resolves the package root from the
// compiled module location (dist/api/routes.js → ../../package.json) and works the
// same under the src layout (src/api/routes.ts → ../../package.json).
const PKG_VERSION = (
  JSON.parse(
    readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'),
  ) as { version: string }
).version;

// Actionable-first ordering for the run list (DES-STUDIO-001 §11.6): a run
// awaiting a human sorts to the top; terminal runs sink.
const STATUS_ORDER: Record<SessionStatus, number> = {
  awaiting_human: 0,
  executing: 1,
  distributing: 2,
  planning: 3,
  failed: 4,
  completed: 5,
  cancelled: 6,
};

function sortActionableFirst(views: SessionView[]): SessionView[] {
  return [...views].sort(
    (a, b) => (STATUS_ORDER[a.session.status] ?? 9) - (STATUS_ORDER[b.session.status] ?? 9),
  );
}

/**
 * `codeGraphDb(repo)` for a repo surface, or `null` after answering **503** — a CURRENT engine that
 * resolved no repo-graph root (`code_graph_root_unresolvable`, wicked-core#406) is a daemon-
 * environment fault, not a bad request and not Fastify's generic 500. The mapping is the shared
 * `codeGraphErrorStatus`; anything it does not classify rethrows unchanged (the stale-addon error
 * keeps its pre-existing shape here).
 */
/**
 * What `GET /repos/:id/graph` answers with 200 (F-2R2-005) — the daemon-side shape the drift guard
 * pins both ways against `wicked-crew-api-types` `RepoGraphResponse` (#533 review, F-5). `graph`
 * present = the estate slice; `graph: null` = not built, with `reason` (and the engine's `finding`
 * when it has one) saying why.
 */
export interface RepoGraphReply {
  graph: CodeGraphData | null;
  reason?: string;
  finding?: RepoFinding;
}

// parseEstateTotals lives in projects/graph.ts — shared with chat-scope.ts (crew#642) to avoid
// a circular import (routes.ts → chat-scope.ts). Re-exported here for backward compat
// (tests import it from routes.js; see top-of-file import for local use).
export { parseEstateTotals };

/** Estate may briefly lock its database on open, even for graph-view and
 * stats. Start both reads together. Only the affected command may retry
 * a SQLite lock, and both share the existing 30 second request budget. */
async function readRepositoryGraph(exe: string, cwd: string, dbPath: string, args: string[]) {
  const deadline = Date.now() + 30_000;
  async function read(argv: string[]): Promise<string> {
    const delays = [40, 100, 250];
    for (let attempt = 0; ; attempt++) {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error('The code map read timed out.');
      try {
        return (await execCapped(exe, argv, { timeout, cwd })).stdout;
      } catch (err) {
        const stderr = (err as { stderr?: unknown } | null)?.stderr;
        const delay = delays[attempt];
        if (typeof stderr !== 'string' || !/\bdatabase(?: table| schema)? is locked\b|\bSQLITE_(?:BUSY|LOCKED)\b/i.test(stderr)
          || delay === undefined || Date.now() + delay >= deadline) throw err;
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
  }
  const [stdout, statsOut] = await Promise.all([
    read(args),
    read(['stats', '--db', dbPath]).catch(() => null),
  ]);
  return { stdout, statsOut };
}

/**
 * (core#2173) Whether the repo's graph at `dbPath` is built ({@link codeGraphBuilt}: a file on disk, a team graph by
 * the engine), or `null` after answering **500** with the reason when the engine cannot tell (**501**
 * `team_graph_unsupported` on an engine without the call, as the other engine-capability refusals). A team graph the
 * engine cannot read is never "not built".
 */
async function codeGraphBuiltOr500(repo: RepoEntry, dbPath: string, probe: TeamGraphProbe, reply: FastifyReply): Promise<boolean | null> {
  try {
    return await codeGraphBuilt(repo, dbPath, probe);
  } catch (err) {
    if (err instanceof TeamGraphUnsupportedError) void reply.code(501).send({ code: 'team_graph_unsupported', error: message(err) });
    else void reply.code(500).send({ error: message(err) });
    return null;
  }
}

function codeGraphDbOr503(repo: RepoEntry, reply: FastifyReply): string | null {
  try {
    return codeGraphDb(repo);
  } catch (err) {
    const status = codeGraphErrorStatus(err);
    if (status === null) throw err;
    void reply.code(status).send({ error: message(err) });
    return null;
  }
}

/**
 * `true` after answering **409** when the repo's registered folder is gone, BEFORE anything spawns
 * there: Node reports a missing spawn `cwd` as `spawn <binary> ENOENT`, which named an installed
 * binary as the fault (rig, tiny-math). The words are the finding's, the same everywhere.
 */
/** A reply a refusal can be sent on: fastify's, or the shared launch function's {@link LaunchReply}. */
interface SendsReply {
  code(statusCode: number): { send(payload?: unknown): unknown };
}

function refusedMissingFolder(repo: RepoEntry, reply: SendsReply): boolean {
  const missing = repoFolderMissing(repo);
  if (missing === null) return false;
  void reply.code(409).send(repoFolderMissingBody(missing));
  return true;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * What the shared launch function answers (DES-CHAT-FIRST-001 C3): the status and body `POST /runs` sends. Shaped like
 * the reply the route body was written against, so the launch policy reads the same in one place for every launcher.
 */
export class LaunchReply {
  statusCode = 200;
  payload: unknown = undefined;
  code(statusCode: number): this {
    this.statusCode = statusCode;
    return this;
  }
  send(payload?: unknown): this {
    this.payload = payload;
    return this;
  }
}

/** Keep correctable launch refusals typed, and preserve error codes in other launch failures. */
/**
 * (crew#1442, coord on #1734) A held run's source pick, for a reshape that keeps it. A pick that can't be read (its
 * store entry gone and the launch trail not read at boot) refuses the launch, 409 `sources_unavailable`, rather than
 * launch it as if the held run had no pick.
 */
export function heldSourcePick(picks: Pick<RunSourcePicks, 'get'>, runId: string): string[] | null {
  try {
    return picks.get(runId);
  } catch (err) {
    throw jobRefusal(409, { code: 'sources_unavailable', error: `the held run's source pick could not be read: ${message(err)}` });
  }
}

export function jobRefusal(status: number, payload: unknown): Error {
  const b = payload as { error?: unknown; code?: unknown } | undefined;
  if (status >= 400 && status < 500 && typeof b?.code === 'string') {
    return new LaunchRefusal(status, b as Record<string, unknown> & { code: string });
  }
  const error = typeof b?.error === 'string' ? b.error : 'The launch was refused.';
  return new Error(`${error}${typeof b?.code === 'string' ? ` (${b.code})` : ''}`);
}

/** Who launches, and where the launch logs. The rest is crew's own and never a client field. */
export interface LaunchContext {
  actor: import('../core/types.js').Actor;
  log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  /** The chat proposal (pid) whose Go launches this run: recorded, and its plan-gate answers must carry `planRev`. */
  fromProposal?: string;
  /** The compose route's own plan launch: a `shape` is judged as a compose, not as a run. */
  target?: 'compose';
  /** (crew#2001) A chat job's Go updating a pull request its chat delivered: the URL that run recorded. A `revisesPr`
   *  that resolves to another URL (the repository id re-pointed since) is refused. */
  revisesPrUrl?: string;
  /** (crew#372) The compose route's own facts, recorded on the launch entry for publish (only with `target: 'compose'`). */
  compose?: import('./compose-facts.js').ComposeFacts;
  /** (api-types 0.196.0) A chat job's Start chose a power run: a launch that would run phased is refused (409
   *  `power_unavailable`) before the engine is called, never started phased with a notice. */
  powerRequired?: boolean;
  helperGateSeats?: string[];
  rigorProfile?: import('wicked-crew-api-types').RigorProfile;
  /** (DES-STANDIN-001 §4, K2a) This launcher asks the stand-in question: a short roster with no consent is answered
   *  `409 stand_in_choice` / `no_usable_helper` before anything is written (`POST /runs`; its callers draw the choice).
   *  Without it a launch takes stand-ins only on the consent a person already gave (the `standInReview` setting). */
  standInChoice?: boolean;
  /** (crew#1884) Launch stand-in-aware without asking (a chat reshape's Start, which cannot ask before it rejects the
   *  held plan): a role the roster is short of holds at the run's stand-in gate, where the person answers. */
  standInAware?: boolean;
}

/**
 * Turns a failed parse into a 400 body, naming any field the schema does not know.
 *
 * Every schema here is `.strict()`, because zod's default is to STRIP unknown keys — which made a
 * misspelled optional field a silent behaviour change (FINDING-031). `POST /runs {"clis":[...],
 * "workflowId":"feature"}` — core's field names, not the HTTP layer's — answered `201` and ran the
 * full roster with no workflow. Rejecting is only half the fix: a bare "Invalid request body" leaves
 * the caller comparing their JSON against the source, so the unknown keys are named in `error`
 * itself, where a human and a `curl | jq .error` both see it without reading `details`.
 */
export function invalidBody(err: z.ZodError, what: string): { error: string; details: z.ZodIssue[] } {
  const unknown = err.issues.flatMap((i) => (i.code === 'unrecognized_keys' ? i.keys : []));
  const error =
    unknown.length > 0
      ? `${what}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown
          .map((k) => `\`${k}\``)
          .join(', ')} — this endpoint does not accept ${
          unknown.length > 1 ? 'them' : 'it'
        }, and ignoring ${unknown.length > 1 ? 'them' : 'it'} would run a different request than you sent`
      : namedIssues(what, err.issues);
  return { error, details: err.issues };
}

/**
 * crew#662: a schema rejection that is NOT an unknown key names the field and what was expected —
 * `Invalid request body: \`revisesPr\` — Expected number, received boolean`. The bare
 * "Invalid request body" sent a caller off to misdiagnose the contract. Up to three issues are
 * spelled out; the rest are counted (all of them stay in `details`).
 */
function namedIssues(what: string, issues: readonly z.ZodIssue[]): string {
  if (issues.length === 0) return what;
  const shown = issues.slice(0, 3).map((i) => (i.path.length > 0 ? `\`${i.path.join('.')}\` — ${i.message}` : i.message));
  const more = issues.length > 3 ? `; and ${issues.length - 3} more (see details)` : '';
  return `${what}: ${shown.join('; ')}${more}`;
}

/** First value of a possibly-repeated query param, WITHOUT trimming — `''` is PRESERVED because a
 *  blank `scope`/`scope_prefix` is meaningful to estate (root / whole-subtree), unlike an omitted
 *  one. Returns undefined only when the param is absent. */
function firstQueryValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Parse an optional `since`/`until` date-bound query param (unix SECONDS). Returns the parsed
 * non-negative integer, `undefined` when the param is absent or blank, or the sentinel `'invalid'`
 * when it is present but not a non-negative integer — the caller turns `'invalid'` into a 400 that
 * names the offending param (a silently-dropped bad bound would answer a different date question
 * than the one asked).
 */
function parseUnixSecondsParam(raw: string | undefined): number | undefined | 'invalid' {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return 'invalid';
  return n;
}

/**
 * Inclusive `[since, until]` date-range predicate (unix seconds) shared by the memory + rules
 * browse filters. An item with NO `created_at` is EXCLUDED whenever either bound is set — an
 * unknown creation time is never asserted in range, and never fabricated (crew never invents a
 * timestamp for a row the store did not stamp). With NEITHER bound set every item passes, so the
 * un-filtered browse is unchanged.
 */
function withinDateRange(
  createdAt: number | undefined,
  since: number | undefined,
  until: number | undefined,
): boolean {
  if (since === undefined && until === undefined) return true;
  if (typeof createdAt !== 'number') return false;
  if (since !== undefined && createdAt < since) return false;
  if (until !== undefined && createdAt > until) return false;
  return true;
}

/** One `proposal.list` row as the approve route reads it (the wire is untyped JSON from estate). */
type ProposalRow = {
  id: string;
  kind_type?: unknown;
  payload?: unknown;
  facets?: unknown;
  provenance?: Record<string, unknown>;
};

/** A JSON object whose every value is a string (a facet/intent tuple, axis→value). */
function isStringRecord(v: unknown): v is Record<string, string> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v as Record<string, unknown>).every((x) => typeof x === 'string')
  );
}

// `policyProposalToRule` lives beside THE landing (policy-landing.ts); re-exported for its callers.
export { policyProposalToRule } from './policy-landing.js';

/** A JSON object whose every value is a number (a coverage breakdown map). */
function isNumberRecord(v: unknown): v is Record<string, number> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.values(v as Record<string, unknown>).every((x) => typeof x === 'number')
  );
}

/**
 * Shape one estate `memory.list` item (`{ memory_id, scope, content, tier, facets, created_at }`)
 * into the wire {@link MemoryItem}. `memory.list` (the management browse) surfaces per-item
 * `facets` — the reason the surface can filter by facet at all; `score` is absent (list is not
 * relevance-ranked) and simply omitted. String fields missing on the wire degrade to `''` rather
 * than throwing on one item. (The same shape parses a `memory.recall` item unchanged — recall
 * carries no facets, so `facets` degrades to `{}`.)
 */
function shapeMemoryItem(raw: unknown): MemoryItem {
  const r: Record<string, unknown> =
    typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const item: MemoryItem = {
    id: str(r['memory_id']),
    content: str(r['content']),
    tier: str(r['tier']),
    scope: str(r['scope']),
    facets: isStringRecord(r['facets']) ? r['facets'] : {},
  };
  if (typeof r['score'] === 'number') item.score = r['score'];
  // `created_at` (unix seconds) rides through from estate `memory.list` verbatim — the "added" time
  // the surface date-filters on. Absent on an item the store did not stamp; never fabricated.
  if (typeof r['created_at'] === 'number') item.created_at = r['created_at'];
  // crew#1697: a retired row (`memory.list {retired: true}`) carries when it was retired.
  if (typeof r['retired_at'] === 'number') item.retired_at = r['retired_at'];
  return item;
}

/** Shape the estate `memory.coverage` result (`{ total, by_tier, by_kind }`) into the wire
 *  {@link MemoryCoverageResponse}. A shape estate never produces is an UPSTREAM fault — thrown as an
 *  {@link EstateMcpError} (→ 502), never silently coerced to zeroes. */
function shapeMemoryCoverage(raw: unknown): MemoryCoverageResponse {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : undefined;
  if (r === undefined || typeof r['total'] !== 'number' || !isNumberRecord(r['by_tier']) || !isNumberRecord(r['by_kind'])) {
    throw new EstateMcpError('memory.coverage returned an unexpected shape');
  }
  return { total: r['total'], by_tier: r['by_tier'], by_kind: r['by_kind'] };
}

// Closed facet vocabularies for the `GET /governance/rules` browse filters (wiki-mgmt) — the
// wire contract's `RuleBrowseQuery`. Sets, not zod: the query is otherwise free-form and only
// these three facets have a vocabulary to enforce.
const RULE_SEVERITIES: ReadonlySet<string> = new Set(['info', 'warn', 'error', 'critical']);
const RULE_TYPES: ReadonlySet<string> = new Set(['pattern', 'policy']);
const RULE_STATUSES: ReadonlySet<string> = new Set(['active', 'retired', 'all']);

// Repo names become directory components under the state-home-derived repos root — reject anything
// that would allow path traversal (slashes, dots-only segments, control chars).
const SAFE_REPO_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export const RegisterRepoSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(128)
    .regex(SAFE_REPO_NAME, 'Repository name must start with a letter/digit and contain only letters, digits, dots, hyphens, and underscores'),
  // For local registration: path to an existing git repo on disk.
  // For remote clone: optional clone destination (absolute path); if omitted,
  // defaults to the state-home-derived repos root plus <name>.
  rootPath: z.string().optional(),
  gitUrl: z.string().optional(),
  /** crew#496: the project the register form had selected — the onboarding run is filed there
   *  (membership `crew.run`), not left unfiled while the repo joins the project. */
  projectId: z.string().min(1).max(128).optional(),
  /** crew#496 / crew#632: the launch surface and caller, recorded on the run's launch entry. */
  channel: z.enum(['studio', 'cli', 'api']).optional(),
  actor: z.string().min(1).max(256).optional(),
  /** crew#552: `false` = this onboarding chains no capture-learnings run (a one-off). */
  autoCapture: z.boolean().optional(),
  /** (api-types 0.172.0, DES-APPS-001) A new empty repo under the apps root; no onboarding. */
  create: z.literal(true).optional(),
})
  .refine(
    (d) => {
      const hasRemote = typeof d.gitUrl === 'string' && d.gitUrl.length > 0;
      const hasLocal = typeof d.rootPath === 'string' && d.rootPath.length > 0;
      // create alone (a new empty repo), gitUrl alone (clone to default path), gitUrl + rootPath (clone
      // to custom path), or rootPath alone (register existing local repo) — all valid.
      return d.create === true ? !hasRemote && !hasLocal : hasRemote || hasLocal;
    },
    { error: 'Provide create (a new empty repo), or gitUrl (remote clone) or rootPath (local registration), or both of those.' },
  );

/** `POST /repos/:id/onboard`'s optional body (crew#496): where to file the run, and who asked. */
const OnboardBodySchema = z.strictObject({
  projectId: z.string().min(1).max(128).optional(),
  channel: z.enum(['studio', 'cli', 'api']).optional(),
  actor: z.string().min(1).max(256).optional(),
  /** crew#552: `false` = this onboarding chains no capture-learnings run (a one-off). */
  autoCapture: z.boolean().optional(),
});

/**
 * The launch body. Every field but `problem` is optional, which is what made stripping dangerous:
 * omitting one is a legitimate request that gets an engine default, so a MISSPELLED one was
 * indistinguishable from an omitted one and the run went ahead on a configuration the caller never
 * asked for (FINDING-031).
 *
 * The names differ from core's on purpose and this is the trap worth knowing about: core's
 * `LaunchSpec` takes `clis` (an array) and `workflow`, this takes `clisJson` (a JSON *string*) and
 * `workflow`, and the `/ws` `sessionStarted` frame reports the chosen workflow as `workflowId`. A
 * caller who reads the event stream to learn the field names arrives at `workflowId`, which this
 * schema does not accept — so `.strict()` is what turns that trip into a 400 instead of an
 * unworkflowed run reported as `201`.
 */
// The request-body schemas below are exported so `tests/wire-contract.test.ts` can prove, at
// compile time, that every body the published contract (`wicked-crew-api-types`) lets a client
// send is a body these schemas accept — the request-direction half of the drift guard (task #84).
export { PlanSchema };

/** crew#825: the issue refs a launch leaves out of the linked-issue expansion. */
const ExcludeLinkedIssuesSchema = z
  // (crew#2011 G1b) A GitLab issue as a preview answers it: `group/sub/project#541`, or its work item URL.
  .array(z.string().max(2048).regex(/^\s*(?:\d+|(?:(?:[\w.-]+\/){0,20}[\w.-]+)?#\d+|https:\/\/\S+\/-\/(?:issues|work_items)\/\d+\S*)\s*$/i, 'an issue ref: 541, #541, repo#541, owner/repo#541, group/sub/project#541 or a GitLab issue URL'))
  .max(50)
  .optional();

/**
 * F43: the seats a chat job (or a chat document's helpers) may name, and the ones its Start re-checks, in roster order:
 * the seats that can work now (enabled for council, work-eligible, not signed out), opt-in seats INCLUDED (crew#1590):
 * naming or picking one is the opt-in. The default launch rule ({@link defaultLaunchRoster}: no opt-in seat unless it
 * is the only one left) applies where nobody chose, the pool work is drawn from (`jobSeatPool`).
 */
export function proposalRoster(
  standing: ReadonlyArray<{ key?: unknown; display_name?: string; enabled_for_council?: boolean; seat_eligible_for_work?: boolean; auth?: string; headless_invocation?: unknown }>,
): Array<{ key: string; name: string; runs?: string }> {
  const canWork = standing.filter((s) => s.enabled_for_council && s.seat_eligible_for_work !== false && s.auth !== 'signed_out');
  return canWork.map((s) => {
    const key = String(s.key);
    // Said only for a record that runs another CLI's program: it is that CLI under another name (`core/seat-login.ts`).
    const runs = programOf(s);
    return { key, name: s.display_name || key, ...(runs !== undefined && runs !== loginKey(key) ? { runs } : {}) };
  });
}

/**
 * The default launch roster ({@link defaultLaunchRoster}: no opt-in seats) — plus the opt-in seat a
 * launch NAMES as its lead (`primary`), and (crew#1590) any other seat it names (`named`: a chat job's card seats):
 * naming it is the opt-in.
 */
export function launchRosterNaming<T extends { key?: unknown }>(roster: readonly T[], primary: string | undefined, named: readonly string[] = []): T[] {
  const base = defaultLaunchRoster(roster);
  const wanted = [primary, ...named].filter((k): k is string => k !== undefined && !base.some((s) => s.key === k));
  const extra = wanted.map((k) => roster.find((s) => s.key === k)).filter((s): s is T => s !== undefined);
  return extra.length === 0 ? base : [...base, ...new Set(extra)];
}

/**
 * Why `primary` cannot lead a launch on `clisJson`'s roster, or `null` when it can (DES-TEAMING-002
 * §8.1). The roster is a JSON array of seats keyed by `key`. Leading is WORK (wicked-core#572: the
 * lead pick follows `seat_eligible_for_work`, not the ballot flag — crew#916), so a seat crew's
 * standing marks `work_eligible: false` (signed out, benched, or reviewer-only) cannot lead, nor can a
 * seat the launch would bench (its translated engine `health`). A roster that does not parse is
 * left to the engine's own parse error (the `engineRosterJson` rule).
 */
export function primaryRefusal(primary: string, clisJson: string): string | null {
  let roster: unknown;
  try {
    roster = JSON.parse(clisJson);
  } catch {
    return null;
  }
  if (!Array.isArray(roster)) return null;
  const seats = roster.filter((s): s is { key: string; work_eligible?: unknown; work_ineligible_reason?: unknown } =>
    typeof s === 'object' && s !== null && typeof (s as { key?: unknown }).key === 'string');
  const keys = seats.map((s) => s.key);
  const seat = seats.find((s) => s.key === primary);
  if (seat === undefined) {
    return `primary names a seat that is not in this launch's roster: ${primary} (roster: ${keys.join(', ') || 'none'})`;
  }
  if (seat.work_eligible === false) {
    const why = typeof seat.work_ineligible_reason === 'string' && seat.work_ineligible_reason !== '' ? ` (${seat.work_ineligible_reason})` : '';
    return `primary names a seat that cannot take work: ${primary}${why} — pick another seat`;
  }
  // The engine takes an explicit lead without a health check, so a seat the launch benches (the
  // translated `health.usable: false` — a reading from a client before `work_eligible` included)
  // cannot lead either.
  const health = (toEngineSeat(seat) as { health?: { usable?: unknown; reason?: unknown } }).health;
  if (health?.usable === false) {
    const why = typeof health.reason === 'string' && health.reason !== '' ? ` (${health.reason})` : '';
    return `primary names a seat that cannot take work: ${primary}${why} — pick another seat`;
  }
  return null;
}

/** (api-types 0.232.0, J6 K1) {@link DomainScope}: what a domain model run covers. */
const DomainScopeSchema = z.strictObject({
  intent: z.string().trim().min(1).max(2000),
  phrases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  scopeHash: z.string().regex(/^[0-9a-f]{64}$/u, 'scopeHash is the 64-hex hash the scope card gave').optional(),
  description: z.string().trim().min(1).max(200).optional(),
});

export const LaunchSchema = z.strictObject({
  problem: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  clisJson: z.string().min(1).optional(),
  /** (api-types 0.128.0; DES-TEAMING-002 §8.1) The seat that leads the run (the PA): a key in the
   *  launch roster. Omitted ⇒ the engine picks at random (`path.started.selection`). */
  primary: z.string().min(1).optional(),
  entityMode: z.enum(['shared', 'isolated']).optional(),
  humanConfirm: z.string().min(1).optional(),
  repoRef: z.string().min(1).optional(),
  workflow: z.string().min(1).optional(),
  /** DES-TEAMING-002 T3 — a user-composed plan (`LaunchRunBody.plan`), forwarded to the engine,
   *  which publishes `plan.proposed{by:"human"}` and holds it at a `plan_approval` gate when the
   *  approval matrix says so. Mutually exclusive with `workflow` (refine below). */
  plan: PlanSchema.optional(),
  /** DES-PROJECT-001 §2.2 — file the run into a project; membership attaches atomically with
   *  the launch record. Unknown/archived ⇒ the launch fails (never a silent unfiled run). */
  projectId: z.string().min(1).optional(),
  /** crew#293 — `"pr"` appends the hardened deliver Tool phase (push run branch + `gh pr create`)
   *  to a PER-RUN copy of the selected workflow; requires `workflow` (enforced by the refine
   *  below, so the 400 happens at parse time, not after the adapter is consulted). crew#393 —
   *  `"none"` explicitly declines delivery (legal with or without a workflow); OMITTED means the
   *  daemon decides: repo-scoped + a CODE-WORK workflow (a def with an `executes_code` phase)
   *  defaults to `"pr"` (flippable via the `deliverDefault` setting), everything else to
   *  `"none"` — see the resolution below. */
  deliver: z.enum(['pr', 'none']).optional(),
  /** F-E2E-030 — who confirms the deliver phase. `'human'` (the default when omitted): the engine
   *  pauses before the composed `deliver` Tool unit pushes and opens the PR, whatever
   *  `humanConfirm` says. `'auto'`: the caller's EXPLICIT opt-out — the push and PR follow verify
   *  unattended, under the daemon's active gh account; a UI sending it must name the posture
   *  "auto-deliver" to its operator. Additive; an older daemon's schema rejects it with a 400. */
  deliverGate: z.enum(['human', 'auto']).optional(),
  /** DES-UX-001 §8.3 (CREW-UX-3) — the run this launch retries. Must name an EXISTING run id
   *  (the route checks the store and 400s with a named error otherwise); persisted via the
   *  `run.launched` audit entry + retry index and echoed as `AgentSession.retry_of`. */
  retryOf: z.string().min(1).optional(),
  /** wicked-studio#27 (api-types 0.19.0) — attach this AD-HOC run to an EXISTING campaign's
   *  surface. Validated against the campaign store before anything launches (unknown ⇒ 404,
   *  engine without campaign bindings ⇒ 501 — never a silently dropped attach); persisted via
   *  the `run.launched` audit entry + group index, echoed as `AgentSession.campaign_id`, and
   *  served under `Campaign.attached_runs`. Provenance only: the run is NOT a DAG node. */
  campaignId: z.string().min(1).optional(),
  /** wicked-studio#27 (api-types 0.19.0) — ad-hoc label group, created on first use: runs
   *  sharing a label form one `RunGroup` on `GET /campaigns`. Persisted/echoed like
   *  `campaignId` (as `AgentSession.group_label`). */
  groupLabel: z.string().min(1).max(200).optional(),
  /** DES-L9 / crew#550 (api-types 0.38.0) — REVISE an OPEN same-repository pull request: its head
   *  branch becomes the run's base and the deliver phase pushes the run's commits onto it (no
   *  second PR), commenting the run record. Needs `repoRef` + `workflow` and `deliver: "pr"`
   *  (explicit `"none"` is a 400; a daemon that resolves the omitted field to `none` is a 409).
   *  Resolved via `gh pr view` at launch — not OPEN / a fork / gh failure ⇒ 409, nothing launched.
   *  Send it only when `GET /health.capabilities.revisesPr === true` (engine ≥ 0.7.27). */
  revisesPr: z.int().positive().optional(),
  /** crew#619 — the chat this run was promoted from; the daemon retains that chat's transcript
   *  on disk until this run reaches a terminal state so the Continue-in-Build prefill is
   *  always reproducible. Optional; omit when the launch is not promoted from a chat. */
  chatId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/).optional(),
  /** crew#632 — the surface that triggered this launch: `studio` (the web UI), `cli` (the
   *  wicked-crew CLI), or `api` (a programmatic caller). Persisted on the `run.launched` audit
   *  entry (`detail.channel`) and served on the run DTO; absent = origin unknown. */
  channel: z.enum(['studio', 'cli', 'api']).optional(),
  /** crew#632 — an opaque caller-supplied identifier for the user or system that triggered the
   *  launch (e.g. a CI job name or a studio tab id). Persisted on the `run.launched` audit entry
   *  (`detail.actor`) and served on the run DTO; absent = caller omitted it. */
  actor: z.string().min(1).max(256).optional(),
  /** crew#825 (api-types additive) — issue refs the intent names that the daemon must NOT read and
   *  append (`541`, `#541`, `repo#541`, `owner/repo#541`): a reference in passing is not a request to inline
   *  the issue. They are answered as `linkedIssues[].excluded`. Send only when
   *  `GET /health.capabilities.linkedIssuesExclude === true`. */
  excludeLinkedIssues: ExcludeLinkedIssuesSchema,
  /** wicked-core#850 (api-types 0.102.0) — the EXPLICIT reduced-assurance opt-in: the creator's seat
   *  may evaluate and a judge-less gate may pass, disclosed on every receipt. `false` is an explicit
   *  "full assurance", the same as omitting it: the launcher never chooses for the caller, and a
   *  full-assurance launch on a one-CLI roster is answered with `assuranceNotice` (`core/assurance.ts`). */
  reducedAssurance: z.boolean().optional(),
  /** (api-types 0.231.0, DES-STANDIN-001 §4) A PERSON's consent to stand-in checks for this job: the answer to a
   *  `409 stand_in_choice` (its `retryWith`). A worker's bearer gets 403; never with `reducedAssurance`. */
  standIns: z.literal(true).optional(),
  /** (api-types 0.149.0, program DES-POWER-MODE) Power mode for this launch. Omitted: the daemon's
   *  `powerModeDefault` setting (on when unset). Applies to a repo-scoped plan or preset launch only. */
  power: z.boolean().optional(),
  /** QE-IN-APP-WORKFLOWS (api-types 0.106.0) — the operator's EXPLICIT skip of a required QE
   *  acceptance, with a reason (labelled on the run, every gate and the delivery), or its explicit
   *  force (no score waiver). Forwarded only when sent; crew never decides either for the caller,
   *  and the engine refuses either on a run whose workflow does not require QE acceptance. */
  skipQeAcceptance: z.strictObject({ reason: z.string().trim().min(1).max(2000) }).optional(),
  forceQeAcceptance: z.boolean().optional(),
  /** (api-types 0.192.0, DES-CATALOG-002 §4.4) What this launch is the shape of; judged against the current catalog. */
  shape: LaunchShapeSchema.optional(),
  /** (DES-CATALOG-002 §2.d piece 2, CS4) The documents the run reads: chat source tokens, authorised again against
   *  `chatId` and staged read-only before the engine is called. `[]` = none (a retry inherits nothing). */
  documents: z.array(z.string().trim().min(1).max(300)).max(RUN_DOCS_TOKENS_MAX).optional(),
  /** (DES-CATALOG-002 §2.d piece 4, CS4) The run's source pick (registered source names); `[]` = none. */
  sources: z.array(z.string().trim().min(1).max(100)).max(RUN_SOURCES_MAX).optional(),
  /** (api-types 0.232.0, J6 K1) A domain-extraction launch's scope: required on that workflow, refused on any other. */
  domainScope: DomainScopeSchema.optional(),
}).refine((b) => b.domainScope === undefined || b.workflow === DOMAIN_EXTRACTION_WORKFLOW, {
  path: ['domainScope'],
  error: 'domainScope is the scope of a domain-extraction launch; this launch names another workflow',
}).refine((b) => b.workflow !== DOMAIN_EXTRACTION_WORKFLOW || b.domainScope !== undefined, {
  path: ['domainScope'],
  error: 'a domain model run needs its scope: say what the model should cover (domainScope.intent)',
}).refine((b) => b.documents === undefined || b.documents.length === 0 || b.chatId !== undefined, {
  path: ['documents'],
  error: 'documents are chat tokens: send the chatId they were named in',
}).refine((b) => b.standIns !== true || b.reducedAssurance !== true, {
  path: ['standIns'],
  error: 'standIns and reducedAssurance are mutually exclusive: stand-in checks are labelled checks, reduced assurance skips them',
}).refine((b) => b.skipQeAcceptance === undefined || b.forceQeAcceptance !== true, {
  path: ['forceQeAcceptance'],
  error: 'skipQeAcceptance and forceQeAcceptance are mutually exclusive — skip it with a reason, or force it',
}).refine((b) => b.plan === undefined || b.workflow === undefined, {
  path: ['plan'],
  error: 'plan and workflow are mutually exclusive — a launch carries a plan or names a preset, not both',
}).refine((b) => b.plan !== undefined || b.deliver !== 'pr' || b.workflow !== undefined, {
  path: ['deliver'],
  error: 'deliver: "pr" requires a workflow — a free-text run has no def to append the deliver phase to',
}).refine((b) => b.deliverGate === undefined || b.deliver !== 'none', {
  // F-E2E-030: a deliver-gate posture on a launch that declines delivery is a contradiction the
  // caller should hear about, not a silent no-op. (A launch that OMITS `deliver` may still
  // resolve to no deliver unit — repo-less, free-text, read-only def; the field is then inert.)
  path: ['deliverGate'],
  error: 'deliverGate has no meaning with deliver: "none" — there is no deliver phase to gate',
}).refine((b) => b.campaignId === undefined || b.groupLabel === undefined, {
  path: ['groupLabel'],
  error: 'campaignId and groupLabel are mutually exclusive — a run files onto ONE grouping surface (an existing campaign, or a label group)',
}).refine((b) => b.revisesPr === undefined || (b.repoRef !== undefined && b.workflow !== undefined), {
  path: ['revisesPr'],
  error: 'revisesPr needs repoRef and workflow — a revision bases a repo-scoped, def-driven run on the pull request\'s branch',
}).refine((b) => b.revisesPr === undefined || b.deliver !== 'none', {
  path: ['revisesPr'],
  error: 'revisesPr needs deliver: "pr" — a launch that declines delivery has no phase to push the revision with',
});

/** The escalation arms (wicked-core#469 / #467): approve-shaped, no `amend` / `amendScope`.
 *  `extend` | `targeted` | `accept_partial` answer the gate of a repo-checks floor that did not
 *  finish (`repo_checks_timeout`) — the engine re-runs the floor on the tree as it stands with 2×
 *  bounds, the targeted test set, or the unfinished checks waived; `accept_suggestion` adopts the
 *  evaluator's discarded, pinned edit as the creator's amendment; `rejudge` (api-types 0.134.0)
 *  re-runs the judge of a `judge_unavailable` gate on the same work, the step's seat not run again.
 *  The ENGINE refuses each at any other gate (a 409 naming the gate it answers) — and `rejudge`
 *  while no judge seat is eligible ({@link GateInfo.rejudge} says beforehand). */
export const ESCALATION_ACTIONS = ['extend', 'targeted', 'accept_partial', 'accept_suggestion', 'rejudge', 'retry_rules', 'retry_qe'] as const;
/** (e2e-1105 F23, api-types 0.195.0) `retry_qe` (an escalation arm above): REDO THE QE CHECK at the gate of the run's QE
 *  step whose isolated reviewer gave no verdict on the work (INCONCLUSIVE, no reviewer seat, or no bound verdict). The
 *  engine (wicked-core `HumanDecision::RetryQe`, core#1312) runs the QE step again from fresh evidence with a new
 *  isolated reviewer session, never on an author of the work outside reduced assurance; it is never a verdict (QE stays required, only that
 *  reviewer's PASS counts) and is capped at 2 per QE step and tree. The engine refuses it (409) at any other gate,
 *  at the cap, and when no reviewer seat can run now. */
/** (DES-RULE-CHECK-001 S2, api-types 0.190.0) At a gate the steering-rule check holds or denies:
 *  `retry_rules` (an escalation arm above) re-runs the rule check on the same work, the step's seat
 *  not run again; `skip_rules` skips held rules (unchecked, a waiver to confirm, or, rev 2 / api-types
 *  0.193.0, disputed: no council ruling), each with a written reason (`skipRules: [{id, reason}]`,
 *  required), then re-runs it. A skip is labelled on the run, the gate and the delivery receipts.
 *  Since wicked-core-ts 0.15.30 the engine takes both wherever a rule layer is in the gated unit's
 *  denial record (behind a reviewer's FAIL, at `review_adjudication`), refuses them at any other
 *  gate, and refuses a skip of a rule that is not held (a broken rule denies, a council's broken
 *  ruling too): crew forwards both unfiltered, so the engine is the one check, and its refusal is
 *  the 409. Skipping is the human operator's call alone. */
export const SKIP_RULES_ACTION = 'skip_rules' as const;
/** (core#820) A consent gate's answer token: `consent:<choice id>` approves that row of the dry-run
 *  plan (the engine refuses an id its plan does not offer); `reject` stays the decline. */
export const CONSENT_CHOICE_ACTION = /^consent:[A-Za-z0-9_-]{1,32}$/u; // core `parse_plan` caps a choice id at 32
const isEscalationAction = (a: string | undefined): boolean =>
  a !== undefined && ((ESCALATION_ACTIONS as readonly string[]).includes(a) || CONSENT_CHOICE_ACTION.test(a));

/** `POST /runs/:id/gate` (api-types 0.38.0 `GateDecision`; DES-L1 PR-2). Additive arms: `action`
 *  names the arm (`approve` | `request_changes` | `reject`; absent = today's two-arm mapping of
 *  `approve`), `amendScope` says where an approve's `amend` lands (`cursor` = the gated unit, today's
 *  behaviour | `creator` = the first creator phase at/after the cursor — an intake steer reaches the
 *  phase that implements). `request_changes` sends a NOT-PASS review back to the creator with the
 *  findings in context (`amend` = the operator's note). A disagreement between `action` and
 *  `approve` is a 400 that names both. The escalation arms ({@link ESCALATION_ACTIONS}) require
 *  `approve: true` and take no `amend` / `amendScope` / `plan`.
 *
 *  `amend_intent` (wicked-core#555) approves the gate AND AMENDS THE RUN'S INTENT: `amend` is
 *  what the acceptance list now says (required, non-empty), `approve: true`, and no `amendScope`
 *  — an intent amendment reaches every unit at or after the cursor, which is what makes it reach
 *  the LATER EVALUATOR. It is the only arm that can descope a run mid-flight.
 *
 *  `operator_judgment` (api-types 0.135.0, operator ruling 2026-10-21) is "approve as your own
 *  judgment" at a FAILED REPO-CHECKS FLOOR's escalation gate: `approve: true`, the written rationale
 *  in `amend` (required, non-empty), no `amendScope` or `plan`. The engine records it on the gate
 *  receipt as an operator judgment overriding the floor ("floor overridden by operator", on the
 *  run and the delivery too) and refuses it (409, gate left open) at any other gate and while any
 *  other layer of the gate also denied. QE acceptance is never waived by it. */
export const OPERATOR_JUDGMENT_ACTION = 'operator_judgment' as const;
/** (j4-gates, api-types 0.139.0) SKIP QE ACCEPTANCE at a gate — the launch's `skipQeAcceptance`,
 *  given later: `approve: true`, the written reason in `amend` (required, non-empty), no
 *  `amendScope` or `plan`. The engine (wicked-core `HumanDecision::SkipQe`) records the run's QE
 *  decision as `skipped` by the operator ("QE acceptance skipped by operator: <reason>"), labelled on
 *  the run, every later gate and the delivery, and answers: the gate before the deliver step (this
 *  route lets the delivery go without a QE PASS, saying so), the escalation gate of a unit only QE
 *  denied (it counts), or a failed floor's gate with QE behind it (it re-opens on the floor alone).
 *  Refused (409, gate left open) everywhere else and on a run that does not require QE. */
export const SKIP_QE_ACTION = 'skip_qe' as const;
/** (DES-RULE-CHECK-001 S2) The engine's `skip_rules` amend: `[{"id", "reason"}]`, reasons trimmed. */
export function skipRulesAmend(skips: ReadonlyArray<{ id: string; reason: string }>): string {
  return JSON.stringify(skips.map((s) => ({ id: s.id.trim(), reason: s.reason.trim() })));
}

/** (studio#923) The label an operator's QE skip carries on the run, every later gate and the
 *  delivery — the engine's words ("QE acceptance skipped by operator: <reason>"). */
export const QE_SKIPPED_BY_OPERATOR_LABEL = 'QE acceptance skipped by operator' as const;

export const GateSchema = z.strictObject({
  approve: z.boolean(),
  amend: z.string().optional(),
  action: z
    .union([
      z.enum(['approve', 'request_changes', 'reject', 'edit_plan', 'amend_intent', OPERATOR_JUDGMENT_ACTION, SKIP_QE_ACTION, SKIP_RULES_ACTION, USE_STAND_INS_ACTION, ...ESCALATION_ACTIONS]),
      z.string().regex(CONSENT_CHOICE_ACTION, 'a consent choice is `consent:<choice id>`'),
    ])
    .optional(),
  amendScope: z.enum(['cursor', 'creator']).optional(),
  /** (api-types 0.231.0, DES-STANDIN-001 §3.10) With `action: 'use_stand_ins'`: this job only, or every job (also
   *  saves the `standInReview: 'always'` setting). */
  scope: z.enum(['job', 'always']).optional(),
  /** DES-TEAMING-002 T3 — approve a `plan_approval` gate WITH AN EDIT (`GateDecision.plan`). */
  plan: PlanSchema.optional(),
  /** api-types 0.44.0 — the gate this decision answers (its unit `ord`). A mismatch with the run's
   *  open gate is a 409 `gate_changed`: the decision was made on a gate that is no longer open. */
  ord: z.int().nonnegative().optional(),
  /** (crew#1698, api-types 0.231.0) The OPENING of the gate this decision answers (`awaitingHuman.gateSeq`): a gate that
   *  closed and re-opened since, at the same ord too, is a 409 `gate_changed`. */
  gateSeq: z.int().positive().optional(),
  /** (api-types 0.192.0, DES-CATALOG-002 §4.6) At a `plan_approval` gate: the plan revision this answer was made on.
   *  Passed with `ord` into the engine's own serialized decision, which refuses a stale one (`gate_changed`). */
  planRev: z.int().nonnegative().optional(),
  /** (api-types 0.156.0, DES-VOICE) The person answered by voice and confirmed it on screen: recorded on the
   *  `gate.decided` audit line and the decided-gate history ("by voice, confirmed"). It grants nothing. */
  input: z.literal('voice').optional(),
  /** (program DES-LEARN §3.1, api-types 0.160.0) On a steering-author propose gate: the drafted rule ids
   *  (`GET /governance/steering/author/:runId/draft`) the person keeps. Only those land; the rest are
   *  declined. Absent = every drafted rule lands, as before. 409 `no_draft` unless the run waits at its
   *  steering-author propose gate with a readable draft; 400 with anything but a plain approve. */
  keepRules: z.array(z.string().min(1).max(256)).max(500).optional(),
  /** (DES-RULE-CHECK-001 S2, api-types 0.190.0) With `action: 'skip_rules'`: the held rules to skip
   *  (unchecked, waived or disputed), each with the person's written reason. */
  skipRules: z
    .array(z.strictObject({ id: z.string().trim().min(1).max(256), reason: z.string().trim().min(1).max(2000) }))
    .min(1)
    .max(500)
    .optional(),
}).refine(
  (b) => (b.action === SKIP_RULES_ACTION) === (b.skipRules !== undefined),
  { path: ['skipRules'], error: 'skip_rules needs `skipRules`: [{id, reason}] for each rule you skip (unchecked, waived or disputed), each with your written reason; skipRules goes with skip_rules only' },
).refine(
  (b) => (b.action === USE_STAND_INS_ACTION) === (b.scope !== undefined),
  { path: ['scope'], error: "use_stand_ins needs `scope`: 'job' (this job) or 'always' (every job); scope goes with use_stand_ins only" },
).refine(
  (b) => b.action !== USE_STAND_INS_ACTION || (b.approve && b.amend === undefined && b.amendScope === undefined && b.plan === undefined),
  { path: ['action'], error: 'use_stand_ins takes approve: true and no amend, amendScope or plan' },
).refine(
  (b) => b.action !== SKIP_RULES_ACTION || (b.approve && b.amend === undefined && b.amendScope === undefined && b.plan === undefined),
  { path: ['action'], error: 'skip_rules takes approve: true and no amend, amendScope or plan — the reasons ride skipRules' },
).refine(
  (b) => b.skipRules === undefined || new Set(b.skipRules.map((r) => r.id)).size === b.skipRules.length,
  { path: ['skipRules'], error: 'skipRules names a rule twice' },
).refine(
  (b) => b.keepRules === undefined || (b.approve && (b.action === undefined || b.action === 'approve') && b.plan === undefined),
  { path: ['keepRules'], error: 'keepRules goes with a plain approve (no action other than approve, no plan) of a steering-author propose gate' },
).refine(
  (b) => b.action === undefined
    || (b.action === 'approve' || b.action === 'edit_plan' || b.action === 'amend_intent' || b.action === OPERATOR_JUDGMENT_ACTION || b.action === SKIP_QE_ACTION || b.action === SKIP_RULES_ACTION || b.action === USE_STAND_INS_ACTION || isEscalationAction(b.action)) === b.approve,
  { path: ['action'], error: '`action` disagrees with `approve`: request_changes and reject require approve: false; approve, edit_plan, amend_intent, operator_judgment, skip_qe, skip_rules, extend, targeted, accept_partial, accept_suggestion, rejudge, retry_rules, retry_qe, use_stand_ins and consent:<id> require approve: true' },
).refine(
  // (operator ruling 2026-10-21) The override's rationale IS its record: a blank one is a 400 here,
  // before the engine is asked.
  (b) => b.action !== OPERATOR_JUDGMENT_ACTION || (b.amend !== undefined && b.amend.trim() !== ''),
  { path: ['amend'], error: 'operator_judgment needs `amend`: your written rationale — why the failed floor is not the work\'s (an empty one is refused)' },
).refine(
  (b) => b.action !== OPERATOR_JUDGMENT_ACTION || (b.amendScope === undefined && b.plan === undefined),
  { path: ['amendScope'], error: 'operator_judgment takes no amendScope or plan — it answers the failed floor of the gated unit' },
).refine(
  // (j4-gates) A QE skip's reason IS its record, as at launch: a blank one is a 400 here.
  (b) => b.action !== SKIP_QE_ACTION || (b.amend !== undefined && b.amend.trim() !== ''),
  { path: ['amend'], error: 'skip_qe needs `amend`: your written reason for skipping QE acceptance (an empty one is refused)' },
).refine(
  (b) => b.action !== SKIP_QE_ACTION || (b.amendScope === undefined && b.plan === undefined),
  { path: ['amendScope'], error: 'skip_qe takes no amendScope or plan — it answers the run\'s QE acceptance' },
).refine(
  // (wicked-core#555) An intent amendment IS its text: an empty one amends nothing, and the arm's
  // scope is every unit at or after the cursor — which is what makes it reach the evaluator — so
  // `amendScope` cannot narrow it. Both are 400s here rather than a 409 from the engine.
  (b) => b.action !== 'amend_intent' || (b.amend !== undefined && b.amend.trim() !== ''),
  { path: ['amend'], error: 'amend_intent needs `amend`: what the run\'s acceptance list now says (approve without an action to proceed unamended)' },
).refine(
  (b) => b.action !== 'amend_intent' || (b.amendScope === undefined && b.plan === undefined),
  { path: ['amendScope'], error: 'amend_intent takes no amendScope or plan — an intent amendment reaches every unit at or after the cursor, which is what makes it reach the evaluator' },
).refine(
  (b) => !isEscalationAction(b.action) || (b.amend === undefined && b.amendScope === undefined && b.plan === undefined),
  { path: ['action'], error: 'extend, targeted, accept_partial, accept_suggestion, rejudge, retry_rules, retry_qe and consent:<id> take no amend, amendScope or plan — the engine re-runs the floor, adopts the pinned edit, re-runs the judge, the rule check or the QE check, or runs the chosen install as it stands' },
).refine(
  (b) => (b.action === 'edit_plan') === (b.plan !== undefined) || (b.action === undefined && b.plan !== undefined),
  { path: ['plan'], error: 'an edited plan answers a plan_approval gate: `plan` needs approve: true with `action` omitted or edit_plan, and edit_plan needs `plan`' },
).refine(
  // (crew#1139) `amend` beside a plan is the operator's note to the steps it releases (the engine lands
  // it on the plan's first creator step); a plan gate's note has no scope to choose.
  (b) => b.plan === undefined || (b.approve && b.amendScope === undefined),
  { path: ['plan'], error: '`plan` is an approve WITH an edited plan: approve: true, and no amendScope (a note in `amend` lands on the plan\'s first creator step)' },
).refine(
  (b) => b.amendScope === undefined || b.approve,
  { path: ['amendScope'], error: '`amendScope` applies to an approve only (approve: true)' },
);

/** `PUT /runs/:id/guidance` (DES-UX-002 §7.2, CREW-UX-7) — the durable pre-gate note body.
 *  The empty string is a legal body: it CLEARS the note. The byte cap is checked in the route
 *  (not zod's char-counting `max`) so the 400 names the actual limit. */
export const GuidanceSchema = z.strictObject({
  text: z.string(),
});
/** ~8KB — a guidance note is operator prose, not a document store. */
const GUIDANCE_MAX_BYTES = 8192;

/** `POST /runs/:id/cancel` (api-types `CancelRunRequest`): optional, so a bodiless cancel stays valid. */
const CancelSchema = z.strictObject({
  reason: z.string().trim().max(2000).optional(),
  input: z.literal('voice').optional(),
});

const InjectSchema = z.strictObject({
  message: z.string().min(1),
  /** `"all"` broadcasts to every active worker; any other value is a CLI key. */
  target: z.string().min(1).default('all'),
  /** (api-types 0.161.0, DES-VOICE) The person said this note and confirmed it on screen. A person's only (403 for
   *  any other actor); kept on the `run.injected` audit line and stamped on the note's queued/injected frames so the
   *  thread says "You (by voice)". It grants nothing a typed note does not. */
  input: z.literal('voice').optional(),
});

/** (crew#1392) Most characters of a dock steer's words its `run.injected` audit line keeps. */
export const INJECT_WORDS_MAX = 2_000;

/** A dock steer's words as the audit line keeps them: at most {@link INJECT_WORDS_MAX} characters, never half a pair. */
export function injectWords(message: string): string {
  if (message.length <= INJECT_WORDS_MAX) return message;
  let end = INJECT_WORDS_MAX;
  const last = message.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return message.slice(0, end);
}

/** (crew#1698, api-types 0.231.0) `gateSeq`: which OPENING of the gate an answer was made on (`awaitingHuman.gateSeq`,
 *  `GET /runs/:id/gate`'s `gateSeq`). A gate that closed and re-opened since, at the same ord too, is another opening:
 *  409 `gate_changed`. Optional; the ord check stands as before without it. */
const GateSeqSchema = z.int().positive().optional();

export const ResumeSchema = z.strictObject({ ord: z.int().nonnegative().optional(), gateSeq: GateSeqSchema });

// The manual reassign lever (crew#442): `cli` omitted lets the engine's council re-pick, the
// same shape the automatic stall-watchdog escalation uses for an unknown failover target.
const ReassignSchema = z.strictObject({
  ord: z.int().nonnegative().optional(),
  /** (crew#1698) The gate opening a gated reassign answers (see `ResumeSchema`). */
  gateSeq: GateSeqSchema,
  cli: z.string().min(1).optional(),
  /** crew#1153: an operator note that rides a GATED reassign as the approve's amendment. Trimmed in
   *  the route; blank counts as absent. The byte cap (on the raw note) is checked there too so the 400 names the limit. */
  note: z.string().optional(),
});

export const OpenTerminalSchema = z.strictObject({
  cwd: z.string().min(1),
  cmd: z.array(z.string().min(1)).min(1).optional(),
  cols: z.int().positive(),
  rows: z.int().positive(),
  // Optional so omission is the SAFE governed default (§7 — `false` is never a
  // default; the ungoverned operator shell must opt in explicitly).
  governed: z.boolean().optional(),
});

/** `POST /seats/:cli/login|logout` body (crew#615): the PTY size, both optional. */
export const SeatSessionSchema = z.strictObject({
  cols: z.int().positive().optional(),
  rows: z.int().positive().optional(),
});

const ResizeTerminalSchema = z.strictObject({
  cols: z.int().positive(),
  rows: z.int().positive(),
});

/** `POST /open` (crew#273) — the studio Files tab's "open with the OS default app" body. */
export const OpenPathSchema = z.strictObject({
  path: z.string().min(1),
  runId: z.string().min(1).optional(),
});

/** `POST /memory/retire` body (DES-MEM-FACETED-001). `scope_prefix` is REQUIRED and, after trim,
 *  non-empty (enforced in the route so the 400 names the total-wipe guard): estate `memory.erase`
 *  is subtree-scoped and refuses an empty prefix. `.strict()` for the FINDING-031 posture — an
 *  unknown field is a 400, never silently ignored into a broader erase than the caller sent. */
export const RetireMemorySchema = z.strictObject({
  scope_prefix: z.string(),
});

/** `POST /memory/retire-item` body (studio#206): ONE memory, by its `memory_id` from `GET /memory`.
 *  `.strict()`: a stray `scope_prefix` is a 400, never read as a wider erase than one row. The same body
 *  names the one memory for `POST /memory/erase-item` and `POST /memory/unretire` (crew#1697). */
export const RetireMemoryItemSchema = z.strictObject({
  memory_id: z.string().min(1).max(512),
});

/** `POST /knowledge/forget` body (crew#1697): estate `knowledge.forget`'s own arguments. Exactly one target is
 *  checked at the route (a 400 before any spawn); `.strict()`: an unknown field is a 400. */
export const ForgetKnowledgeSchema = z.strictObject({
  id: z.string().optional(),
  source: z.string().optional(),
  scope_prefix: z.string().optional(),
  confirm_erase_all: z.boolean().optional(),
});

/** `POST /memory/edit` body (wicked-studio's Memory page): ONE memory's new words. `.strict()`: an
 *  unknown field is a 400, never read as something wider than one memory. */
export const EditMemorySchema = z.strictObject({
  memory_id: z.string().min(1).max(512),
  content: z.string().min(1).max(4000),
});

/** estate `memory.capture`'s `kind` for a tier — the kind natural to it, as estate's own proposal
 *  approve picks (`kind_for_tier`), so an edited memory keeps the kind its tier implies. */
const KIND_FOR_TIER: Record<string, string> = {
  working: 'working', episodic: 'episode', semantic: 'fact', procedural: 'skill', archival: 'archive',
};

/** The id `POST /memory/edit` probes erase-by-id with: no memory carries it, so the erase deletes nothing. */
const MEMORY_EDIT_PROBE_ID = 'crew:erase-by-id-probe';

/** The memory ids with an edit in flight: estate has no compare-and-swap, and two edits of one memory
 *  racing would each write a copy. One daemon, so one edit per memory at a time is enough. */
const memoryEditsInFlight = new Set<string>();

/** The error an estate from before wicked-estate#188 answers to `memory.erase {id}`: it knows only the
 *  subtree erase, so it refuses the call (deleting nothing) for want of a `scope_prefix`. */
const ESTATE_NO_ERASE_BY_ID = /scope_prefix \(non-empty\) required/i;

/** crew#1697: how an estate without a tool refuses it. Before wicked-estate#552/#553 `memory.retire`,
 *  `memory.unretire` and `knowledge.forget` are unknown tools (-32602 "unknown tool: …"); a memory implementer
 *  without retirement answers -32601 "… does not support retirement" / "… retirement is unsupported". Either way
 *  nothing was changed. A domain whose store did not open (-32601 "memory domain not available: <why>") is NOT
 *  this: it stays a 502 with its own words (codex review). */
const estateLacksTool = (err: unknown): boolean =>
  err instanceof EstateMcpError &&
  ((err.code === -32602 && /unknown tool/i.test(err.message)) ||
    (err.code === -32601 && /does not support retirement|retirement is unsupported/i.test(err.message)));

/** crew#1697: the count a one-memory estate tool answered (`deleted_count`, `retired_count`, `restored_count`):
 *  0 or 1. Any other answer is estate misbehaving, thrown as an upstream fault (502). */
function oneMemoryCount(raw: unknown, tool: string, key: string): 0 | 1 {
  const n = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)[key] : undefined;
  if (typeof n !== 'number') throw new EstateMcpError(`${tool} returned an unexpected shape`);
  if (n !== 0 && n !== 1) throw new EstateMcpError(`${tool} {id} changed ${n} memories, expected 1`);
  return n;
}

/** crew#1697: the 501 body for an estate that lacks a tool. */
function estateUpgrade(what: string, estatePr: string, unchanged: string): { error: string; code: 'estate_upgrade_required' } {
  return { error: `this wicked-estate ${what} (it needs wicked-estate${estatePr}); upgrade wicked-estate-mcp — ${unchanged}`, code: 'estate_upgrade_required' };
}

/** crew#1697: estate's `knowledge.forget` refusing a target (live-source structure named by id): a conflict, not a fault. */
const ESTATE_FORGET_REFUSED = /knowledge\.forget refused/i;

/**
 * A SKIN-OWNED settings key (crew#323): one lowercase segment under the `studio.` namespace,
 * e.g. `studio.appearance`, `studio.notifications`. The daemon never interprets these values —
 * the settings store is shared with the skin, and the namespace is what makes that legible.
 */
const STUDIO_SETTINGS_KEY = /^studio\.[a-z][a-z0-9-]*$/;

/**
 * Per-key ceiling on a `studio.*` value, as the UTF-8 byte length of its JSON form.
 *
 * 512KB, not "a few KB": `studio.appearance` carries the operator's logo as a data URI, and
 * base64 costs ~33%, so this admits a ~380KB image — a real logo, not a favicon — while a
 * preferences blob like `studio.notifications` spends a few dozen bytes of it. One generous
 * cap covers both because the daemon cannot tell them apart; what it stops is settings.json
 * quietly becoming an asset store. It sits at half of Fastify's 1MiB default body limit, so a
 * realistic multi-key patch (one blob near the cap plus small preference blobs) is still parsed
 * before it is judged — but note the two limits COMPOSE: a body whose keys total more than 1MiB
 * is refused by Fastify with a 413 that this route never sees, so the per-key 400 below is the
 * ceiling on ONE key, not on the patch.
 */
const STUDIO_SETTINGS_MAX_BYTES = 512 * 1024;

/** The actor/audit deps (task #88) — threaded from `createServer`. */
export interface SecurityDeps {
  audit: AuditLog;
  authMode: AuthMode;
  /** The token file's owner (`auth.tokens`); absent for an embedder that brings its own identity source. */
  tokens?: import('./auth-tokens.js').TokenStore | null;
  /** Who may use a terminal (`auth.terminals`); absent for a route set booted without the auth hooks. */
  terminals?: TerminalAccess;
}

/**
 * Daemon-runtime deps the routes read but `createServer` owns: the seat-health fold (crew#274,
 * fed by the daemon's single CoreEvent subscription) and the OS opener for `/open` (crew#273,
 * injectable so tests never actually open anything).
 */
/** A remembered watchdog frame as `GET /runs/:id/events` SERVES it — with the `seq` the published
 *  `RecordedEvent` contract requires (api-types 0.38.0). `daemon: true` rides additively until
 *  api-types 0.39.0 declares it; every consumer today reads unknown keys through. */
type ServedStallFrame = RecordedStallFrame & { seq: number };

/**
 * Stamp the required `seq` onto the daemon-authored frames of a ts-sorted merge. A watchdog frame
 * has no engine `seq` — the engine's log never saw it — so each one rides the seq of the engine
 * record it FOLLOWS (0 before the first). The served array is therefore monotonic non-decreasing in
 * `seq`, and a consumer that re-sorts by seq (studio's narrator) keeps every frame beside the event
 * it was captured after, instead of dropping it to the front on a missing key.
 */
function withServedSeq(
  merged: Array<RecordedEvent | RecordedStallFrame>,
): Array<RecordedEvent | ServedStallFrame> {
  let seq = 0;
  return merged.map((e) => {
    if (!('daemon' in e)) {
      if (typeof e.seq === 'number') seq = e.seq;
      return e;
    }
    return { ...e, seq };
  });
}

/** What `registerRoutes` hands back to the server assembly: the ONE gate decision path, for the
 *  daemon-side actors that answer gates (standing orders, behaviour 10). */
export interface RegisteredRoutes {
  exclusive: <T>(runId: string, fn: () => Promise<T>) => Promise<T>;
  decideGate: (
    id: string,
    decision: unknown,
    actor: import('../core/types.js').Actor,
    extraDetail?: Record<string, unknown>,
  ) => Promise<{ code: number; body: unknown }>;
  /** DC-S4a: the decision service (null when capture is not wired) — the boot re-drive uses it. */
  decisions: DecisionService | null;
  /** DC-S4b: the studio chat recorder (null when capture, the transcript store or the fan-out is not wired). */
  chatRecorder: ChatDecisionRecorder | null;
  /** DC-S7: considered · set aside · cited, and the rules the seats were told about. */
  considerations: ConsiderationService;
  /** `GET /search`'s index: the daemon's frame fan-in feeds it (`ingest`). */
  search: SearchService;
  /** A run as `GET /runs` serves it: launch time, delivery and project joined from the daemon's own records
   *  (DES-RUNS-REVIEW-001: the run review folds these, never the engine's bare record). */
  decorateRun: (view: SessionView) => SessionView;
  /** DES-DEFAULT-EVALS-001 §7: prepare a `run-evals` launch (run the evals in-process, write the report copy). */
  runEvalsPrepare: (input: LaunchRunInput, scope?: RunEvalsScope) => Promise<void>;
  /** DES-CHAT-ARTIFACTS-001 §4 (A2): proposals from a seat's `wicked-make` block (the reply fold feeds `onReply`). */
  chatProposals: ChatProposals;
  /** A3: the one launcher per run id (the draft seam's bus trigger and the boot reconcile go through it). */
  proposalLaunchers: LaunchOnceRegistry;
}

interface RuntimeServices {
  /** Recheck the rebased tree before redelivery; default reads Core.checkRunTree at call time. */
  checkRunTree?: CheckRunTree;
  /** Run a refresh script; tests supply a temp HOME with stub gh and a local origin. */
  redeliverExec?: RedeliverExec;
  /** Read delivered PR status through gh; route tests inject the same stub as the scripts. */
  redeliverGhExec?: GhExec;
  /** DES-CHAT-ARTIFACTS-001 §13 A2: the chat-artifacts TEST configuration — every operation resolves and Go records a
   *  stub dispatch, starting nothing (`WICKED_CHAT_ARTIFACTS_STUB=1`, read by `createServer`). Absent = production.
   *  Since A3, `create` is real in it too whenever {@link launchBoundDraft} is wired; only the unbuilt kinds are stubs. */
  chatArtifactsStub?: boolean;
  /** DES-CHAT-ARTIFACTS-001 §5.2 (A3): the durable bindings of chat-made documents (`interactive/doc-binding.ts`). */
  docBindings?: DocBindingStore;
  /** A6 / PLAN G12: per run, the floor crew measured and the writer's notes (`interactive/landing-record.ts`), served on
   *  a document's checks read. */
  docLandings?: LandingRecordStore;
  /** A3: the draft seam's proposal-bound launch. With {@link docBindings}, `create` is advertised and its real launcher
   *  registered; absent (no draft seam armed) = `create` stays off. */
  launchBoundDraft?: (spec: BoundDraft) => Promise<void>;
  /** A3: remove a bound document's earlier attempt folders before a new attempt reads its base. */
  fenceBoundDraft?: (documentId: string, runIds: readonly string[], mount: string) => void;
  readBoundDraft?: (documentId: string, runId: string, mount: string) => Buffer | null;
  /** A5: the chat seam's proposal-bound refine. With {@link docBindings}, `refine` is advertised and its launcher
   *  registered; absent (no chat seam armed) = `refine` stays off. */
  launchBoundRefine?: (spec: BoundRefine) => Promise<void>;
  /** (program DES-LEARN §3.3) The voice block of the personality a chat in this project uses (the project's
   *  override, else the person's), or null when none is saved; absent = no personalities on this daemon. */
  personaVoice?: (projectId: string | null) => string | null;
  /** Prepare the run review's snapshot, write root and seat. The Retro card can supply an explicit project scope.
   *  Other launches inherit the review schedule's coverage. */
  reviewLaunch?: (input: LaunchRunInput, projectScope?: string) => Promise<void>;
  /** The engine refused a prepared review launch: the review is recorded as never run. */
  reviewLaunchRefused?: (runId: string, reason: string) => void;
  /** Run learnings (src/learnings): what each run proposed to the approve queue; absent = `GET /runs/:id/learnings` 501. */
  runLearnings?: Pick<RunLearningsService, 'view'>;
  /** Run learnings: append the approved learnings that apply to a workflow launch's problem; absent = none. */
  recallLearnings?: (problem: string, repo: string | null, project: string | null) => Promise<{ problem: string; recalled: number }>;
  /** crew#2100: the approved learnings block for a chat answer step on `repos` in `project`; absent or `null` = none. */
  chatLearnings?: (text: string, repos: readonly string[], project: string | null) => Promise<string | null>;
  /** DC-S4a decision capture: the ledger (`<state home>/decisions`), absent = capture off. */
  decisionLedger?: DecisionLedger;
  /** `WICKED_DECISIONS` (off | ledger | on); defaults to `resolveDecisionsMode()`. */
  decisionsMode?: DecisionsMode;
  /** The bus emit for `wicked.crew.decision.*` facts (ids only, never words); absent = no bus. */
  decisionsEmit?: DecisionBusEmit | null;
  /** The watch registry (TR-W5a), for the `watch.*` settings guard; absent or `null` = no registry. */
  watchRegistry?: () => WatchRegistry | null;
  /** The seat images row's reading (`wicked-core seat-image status --json`); tests inject it. */
  seatImageStatus?: () => Promise<SeatImageStatus | null>;
  /** The "Rebuild seat images" runner; tests inject it. */
  seatImageRebuilder?: SeatImageRebuilder;
  /** The cluster install runner, the supervisor reading and the restart request; tests inject them. */
  clusterInstaller?: ClusterInstaller;
  supervisor?: (port: number) => SupervisorKind | null;
  requestRestart?: () => void;
  /** Freeze deliveries (studio idea 15) — `createServer` hydrates one from the audit trail so a
   *  restart keeps the freeze; a directly-driven route set gets a fresh (thawed) switch. */
  deliveryFreeze?: DeliveryFreeze;
  /** Voice mode (DES-VOICE): the local speech-to-text service and the per-person dashboard store. A
   *  directly-driven route set gets a service over the default voice dir and a dashboard store over the state
   *  home (a test runner's own temp one), or none when no state home resolves. */
  voice?: { service: VoiceService; dashboard: VoiceDashboardStore | null; tts?: TtsService };
  /** DES-L9: how `revisesPr` is resolved to a PR head branch (`gh pr view`, 5 s). Injectable so
   *  route tests answer without gh; production uses `core/deliver.ts::resolvePullRequest`. */
  resolvePullRequest?: (repoRoot: string, number: number) => Promise<PullRequestResolution>;
  /** Review provenance must be testable without contacting GitHub or mutating a real clone. */
  reviewChange?: Partial<Pick<ReviewChangeDeps, 'gh' | 'git'>>;
  /** The access check's gh/glab (tests answer without a forge); production: the push identity's gh and glab's sign-in. */
  accessExecs?: ViewExecs;
  /** studio#1324: where the start-on-login read looks (tests); production reads this host's platform and home. */
  startOnLogin?: { platform?: ServicePlatform; home?: string };
  /** crew#627: how the issues a launch's intent links are read (`gh issue view`, 5 s each).
   *  Injectable so route tests answer without gh; production uses `core/linked-issues.ts`. */
  resolveLinkedIssues?: (
    problem: string,
    repoRoot: string | undefined,
    repoRef: string | undefined,
    exclude?: readonly string[],
    /** (DES-PM-001 §3.2) The launch's project: with a registered PM source, refs resolve through its tracker set. */
    projectId?: string | null,
  ) => Promise<LinkedIssuesResult>;
  /** DES-RULE-CHECK-001 S1: the engine's rule match (`Core.matchRules`). Injectable so route tests answer without
   *  the addon; production uses `CoreAdapter.ruleMatcher()` (null on an addon without it: every rule may apply). */
  matchRules?: (argsJson: string) => Promise<string>;
  seatHealth?: SeatHealthTracker;
  /** wicked-studio#284: the stall watchdog's remembered frames for a run — merged into
   *  `GET /runs/:id/events` at serve time so a reloaded page sees the `workerStalled` /
   *  `workerStallEscalated` facts the live socket carried. Absent ⇒ engine events only. */
  stallFrames?: (runId: string) => readonly RecordedStallFrame[];
  /** (crew#1744) The daemon's one `git_url` reader, shared with the review service. Absent (route tests): one of its own. */
  repoOrigins?: RepoOrigins;
  /** (DES-VOICE) The notes said by voice, shared with the `/ws` path that stamps their frames. Absent ⇒ this route
   *  set keeps its own (a directly-driven test). */
  voiceInputs?: VoiceInjectInputs;
  /** DES-SYSTEM-VIEW: the stall watchdog's newest evidence of life for a run (a relay frame or a
   *  busy child process), read by `GET /system`. Absent ⇒ the durable event log alone. */
  runEvidence?: (runId: string) => { at: number; source: 'relay' | 'process' } | undefined;
  /** The watchdog's quiet-clock start for a run it observes (crew#1501); absent before its first sweep. */
  runClockStart?: (runId: string) => number | undefined;
  /** crew#2007: the watchdog's reading that a run's seat prints only reconnect lines; absent ⇒ never said. */
  runReconnecting?: (runId: string) => { since: number; line: string } | undefined;
  /** wicked-crew#2293: the run's worker returned and its checks floor / validator / judge is running: not a seat's turn. */
  runEvaluating?: (runId: string) => boolean;
  /** DES-SYSTEM-VIEW: the system snapshot's command runner (the gateway inspect, estate stats, the
   *  vault record/verify). Injectable for tests; production uses `execCapped`. */
  systemExec?: SystemExecLike;
  /** Run→retry-lineage index (CREW-UX-3) — `createServer` hydrates one from the audit trail so
   *  a restarted daemon still echoes `retry_of`; a directly-driven route set gets a fresh one. */
  retryIndex?: RetryIndex;
  /** Run→ad-hoc-group index (wicked-studio#27) — `createServer` hydrates one from the audit
   *  trail (the SAME `run.launched` scan as `retryIndex`) so attaches survive a restart; a
   *  directly-driven route set gets a fresh one. */
  groupIndex?: GroupIndex;
  /** Run→launch-time index (home command-center run metrics) — `createServer` hydrates one from
   *  the audit trail (the SAME `run.launched` scan as `retryIndex`) so a restarted daemon still
   *  echoes `AgentSession.created_at`; a directly-driven route set gets a fresh one. */
  runTimingIndex?: RunTimingIndex;
  /** Run→operator-guidance index (CREW-UX-7) — `createServer` hydrates one from the audit trail
   *  so a restarted daemon still echoes `guidance`; a directly-driven route set gets a fresh one. */
  guidanceIndex?: GuidanceIndex;
  /** Chat→scope index (crew#502) — `createServer` supplies the one it also reaps on the engine's
   *  `chatClosed` frames (so a reclaimed chat's scratch root goes with it); a directly-driven
   *  route set gets a fresh one. */
  chatScopes?: ChatScopeIndex;
  /** Per-chat turn index (F-RECON-017) — `createServer` feeds one from the CoreEvent fold so
   *  `POST /chats/:id/messages` refuses a send to a seat still mid-turn; a directly-driven route
   *  set gets a fresh one (tests fold frames into it themselves). */
  chatTurns?: ChatTurnIndex;
  /** (ASK-C1) The daemon's record of each chat's ask path; tests inject one to read it back. */
  askPaths?: AskPathIndex;
  /** (ASK-C1) Close a chat the engine holds no row for: the server feeds the synthetic
   *  `chatClosed` frame through its own event fold (and /ws), so DELETE closes exactly the way an
   *  engine close did. `runId` is the path's run, cancelled by this close: its retention hold on
   *  the transcript (crew#619) is released first, so a chat that reuses the id does not inherit
   *  the ended conversation (codex on #808 r3, 1). Absent (tests): the route closes the scope
   *  slot and broadcasts. */
  closeChat?: (frame: CoreEvent, runId: string | undefined, ticket: number) => void | Promise<void>;
  /** DES-L5 (D-13): the chat transcript at rest — `GET /chats/:id.messages`. Absent ⇒ nothing is
   *  persisted and the field is omitted (a directly-driven route in tests). */
  chatTranscripts?: ChatTranscriptStore;
  /** DES-SYSTEM-CHAT: the chat history (kept after a chat ends) and the chat attachments.
   *  Absent ⇒ built here over the transcripts (a directly-driven route set). */
  chatHistory?: ChatHistoryStore;
  chatAttachments?: ChatAttachmentStore;
  /** Run→delivered-PR index (CREW-UX-8, crew#321) — `createServer` hydrates one from the audit
   *  trail so a restarted daemon still echoes `delivery`; a directly-driven route set gets a
   *  fresh one. */
  deliveryIndex?: DeliveryIndex;
  /** The worktree-presence probe behind the `'stranded'` derivation (crew#393) — one stat per
   *  served repo-scoped completed run. Injectable so route tests pin the derivation without
   *  staging directories; defaults to `fs.existsSync`. */
  worktreeExists?: (path: string) => boolean;
  /** The worktree-cleanliness probe behind the `'vacuous'` split of `'stranded'` (crew#311) —
   *  runs only on runs that would otherwise read stranded. Injectable so route tests pin the
   *  derivation without staging real repos; defaults to the TTL-memoized `gitWorktreeIsClean`. */
  worktreeIsClean?: (path: string) => Promise<boolean>;
  /** The run-branch-emptiness probe behind the reaped-worktree half of `'vacuous'` (crew#311) —
   *  runs only on completed repo-scoped runs that would otherwise read `'none'`. Injectable for
   *  the same reason; defaults to the TTL-memoized `gitRunBranchIsEmpty` over the adapter's
   *  repo registry. */
  runBranchIsEmpty?: (repoRef: string, runId: string) => Promise<boolean>;
  /** The background delivery-derivation cache (GET /runs p99): the run DTOs READ this instead
   *  of running the two git probes above at assembly — `createServer` builds one over the
   *  production probes, arms its sweep, and warms it at each run's terminal frame. A
   *  directly-driven route set gets a COLD, unstarted one over the same injectable probes:
   *  reads then answer the stat-only tri-state until a test sweeps or warms it explicitly. */
  deliveryCache?: DeliveryDerivationCache;
  /** The shared one-read-per-run delivery resolution (crew#851). For a served view inside the
   *  completion window — terminal, deliver unit `done`, nothing on record yet — the run routes
   *  AWAIT it before deriving `delivery`, so `status` and `delivery` come from one consistent
   *  read and a run that pushed and opened its PR is never served `'stranded'`. Optional: a
   *  directly-driven route set without one derives as before. */
  deliveryResolver?: DeliveryResolver;
  /** (crew#720) The final-codebase zips (`AgentSession.codebase_archive`, `GET /runs/:id/artifacts/
   *  codebase.zip`, taken again by a post-hoc deliver). Optional: a directly-driven route set without
   *  one serves no archive. */
  codebaseArchives?: CodebaseArchiveStore;
  /** The read-path bound for that await (default `READ_PATH_SETTLE_MS`); tests shorten it. */
  deliverySettleMs?: number;
  /** Def-awareness for the delivery derivation (crew#481 / D-14) — `createServer` injects the
   *  `runCanDeliver(view, runWorkflowDef(view, adapter.listWorkflows()))` closure it also hands
   *  its cache, so the campaigns rollup and the run DTOs classify from ONE predicate. A
   *  directly-driven route set derives the same closure over the adapter's registry when it has
   *  one, else every completed repo-scoped run stays a candidate (today's read). */
  canDeliver?: (view: SessionView) => boolean;
  /** The post-hoc deliver exec (crew#393, `POST /runs/:id/deliver`) — spawns the hardened
   *  deliver script in a run's worktree. Injectable so route tests aim the spawn's HOME/PATH at
   *  a fixture (stub `gh`, local bare origin); defaults to the real `bash -lc` spawn. */
  deliverExec?: DeliverExec;
  /** Stand a lift-conflict-stranded run's worktree back up from its `wicked/<id>` branch when the
   *  engine has reaped it (crew#418) — the post-hoc deliver path uses it before the exec above.
   *  Injectable so route tests never shell out to git; defaults to {@link gitReprovisionWorktree}. */
  reprovisionWorktree?: WorktreeReprovisioner;
  openWithOs?: (target: string) => Promise<void>;
  /** The estate-MCP client behind `/proposals*` AND `/memory*` (DES-MEM-FACETED-001) — one seam for
   *  every operator-facing estate tool (`proposal.*` + `memory.recall`/`memory.coverage`/
   *  `memory.erase`). Injectable so route tests never spawn `wicked-estate-mcp`; defaults to the
   *  real spawn-per-call client (NON-`--readonly`, `WICKED_MEMORY_DB` pinned to the operator global
   *  store — memory.erase is a WRITE). */
  callEstateTool?: typeof callEstateTool;
  /** Seat sign-in presence probe (seat sign-in) — injectable so route tests never read the
   *  developer's real dotfiles. Defaults to the file/env heuristic in seat-signin.ts. */
  signedIn?: (seatKey: string, workerConfigRoot?: string) => boolean | null;
  /** The roster WITH crew's standing (`api/roster-standing.ts`) — `createServer` injects its single
   *  instance so the routes, the interactive seams and the adapter's own launches all bench the
   *  same seats (F-RECON-002/003); a directly-driven route set builds one over `seatHealth` +
   *  `signedIn` above. */
  rosterWithStanding?: RosterWithStanding;
  managedSeats?: ManagedSeats;
  judgeCoverage?: typeof CoreAdapter.judgeCoverage;
  /** Injectable so container-login route tests never spawn the engine or a login container. */
  seatLoginExec?: ExecLike;
  /** The `/ws` fan-out, for the few routes that say something to a thread themselves (a refused
   *  chat seat, F-2R2-007). Absent (unit tests, library use) = nothing is broadcast. */
  broadcast?: (frame: CoreEvent) => void;
  /** The wicked-interactive bridge pool behind `/projects/:id/interactive/*` (DES-MERGE-001
   *  slice 1). Injectable so the integration suite proxies to a FAKE bridge instead of
   *  spawning a real `npx wicked-interactive serve`. */
  interactiveBridges?: InteractiveBridgePool;
  /** F-043 — the directory of the bus db this daemon's interactive seams read, exported to a
   *  bridge the pool spawns as `WICKED_BUS_DATA_DIR`. `null`/absent = not exported. Ignored when
   *  `interactiveBridges` is injected (the injected pool carries its own io). */
  interactiveBridgeBusDataDir?: string | null;
  /** F-046 — the create-time doc → subject-repo binding store the proxy records into and the
   *  draft/demo seams read. Absent = the create stays pure transport (a directly-driven route set). */
  docGrounding?: DocGroundingStore;
  /** crew#899: refresh (or report the staleness of) each checkout a chat opens on. `createServer`
   *  wires {@link freshenCheckout}; absent = checkouts are read as they are (route tests). */
  freshenCheckout?: FreshenCheckout;
  /** The governed doc-delete's handoff-ledger sweep (crew#338) — `createServer` wires the real
   *  four-ledger sweep (live seam instances first, ledger files as fallback); a directly-driven
   *  route set gets an INERT one so unit tests never touch ~/.wicked-crew. */
  dropDocLedgerRows?: (documentId: string, projectId?: string) => DocLedgerSweep;
  /** EP-C2 — where the interactive-review seam records documents' reviews (`<handoff root>/_reviews`).
   *  Absent = the default handoff root under the daemon's state home (read-only here). */
  docReviewsDir?: () => string;
  /** The daemon's in-process error-level log ring (diagnostics) — `createServer` tees the pino
   *  stream into one; a directly-driven route set (tests) gets an honestly-empty tail. */
  errorRing?: ErrorRing;
  /** The pre-fix HOME dead-letter outbox `/diagnostics.governance` points at when it exists
   *  (crew#495): `undefined` = the engine's own default under HOME; `null` = report none — a
   *  directly-driven route set (tests) never has to `stat` the developer's real home. */
  governanceLegacyOutboxPath?: string | null;
  /** The studio asset root `createServer` resolved (bundled or overridden) — diagnostics reads
   *  the bundle's shipped version manifest from it. Absent = headless = `studioBundle: null`. */
  studioRoot?: string;
  /** EP-C1 (tests): the `pack check` runner `POST /editors` uses; default = garden's script as a child. */
  packCheck?: PackCheckRunner;
  /** (tests) the install-time conformance run `POST /editors` uses; default = garden's runner as a child. */
  editorConformance?: ConformanceRunner;
  /** F37 (tests): is a bearer a governed unit's token (the tripwire on the editor and skills writes, `seat-token.ts`);
   *  default = the engine's `resolveEstateScope`. */
  editorUnitTokenProbe?: UnitTokenProbe;
  /** EP-C1 (tests): where `daemon-editors.json` lives; default = the crew state home. */
  editorsStateHome?: string;
  /** (DES-APPS-001 K5) A unit token → its run and step, for `POST /apps/check`; absent = that route answers 503. */
  appsVerifyUnitToken?: (token: string) => Promise<{ runId: string; phase: string } | null>;
  /** (K2b) Grants and action records (`daemon-apps-actions.json`); with `apps`, the action routes serve for real. */
  appsActions?: AppActionStore;
  /** (weekly review) Staged writes' durable store; absent = no stage routes. */
  appsStages?: AppStageStore;
  /** (weekly review) Which chat continues which. */
  appsLineage?: ConversationLineage;
  /** (weekly review) Which apps a conversation built. */
  appsConversationApps?: ConversationApps;
  /** (K2b) Who a viewer is (email, name) for viewer-bound parameters; default: the global git identity for the local actor. */
  appsViewerOf?: (actor: AppsActor) => Promise<Viewer>;
  /** The eval RUN history store behind `/testing/evals[/:id]` — `createServer` builds one over the
   *  daemon state home so every `POST /testing/evals/run` is recorded; a directly-driven route set
   *  (tests) gets one only when it injects it, so a test that never touches the eval routes writes
   *  nothing under `~/.wicked-crew`. */
  evalStore?: EvalRunStore;
  /** The default-evals history (DES-DEFAULT-EVALS-001) — `createServer` builds one beside the eval store; a
   *  directly-driven route set computes and answers runs but stores none unless a test injects one. */
  defaultEvalStore?: DefaultEvalStore;
  /** (tests) where `run-evals` launches write their report copy; default `~/.wicked/evals` (`defaultEvalRunsDir`). */
  evalRunsDir?: string;
  /** The skills seam (skills keystone) — `createServer` builds one over the daemon state home
   *  (seeded from the installed plugin, published); a directly-driven route set gets none and
   *  `/skills*` answers 503 unless a test injects one over a fixture root. */
  skills?: SkillsRuntime;
  /** The skill-usage rollup (`GET /skills/usage`); `createServer` builds one beside the skills seam. */
  skillUsage?: SkillUsageRecorder;
  /** The MCP tools registry (DES-MCP-TOOLS-001 S2) — `createServer` builds one over
   *  `<state home>/mcp`; a directly-driven route set gets none and `/mcp/*` answers 503 unless a
   *  test injects one over a scratch dir. */
  mcp?: McpRegistry;
  /** The MCP broker's call path (DES-MCP-TOOLS-001 S3) over that registry; absent → `POST /mcp/call` 503. */
  mcpBroker?: McpBroker;
  /** (DES-KNOWLEDGE-DATA-001 §7) The data gate over the same registry; absent → no live source reaches an agent. */
  dataGate?: DataGate;
  /** (DES-CATALOG-002 CS4) Each run's source pick (`<state home>/mcp/run-source-picks.json`), the record CS10's fence
   *  reads. Absent (with `dataGate` absent too) = a launch with `sources` is refused (this daemon can't pick). */
  runSourcePicks?: RunSourcePicks;
  /** (DES-CATALOG-002 CS4) Where a run's documents are staged, one folder per run, OUTSIDE the state home (core's Read
   *  fence denies every state-home entry to workers). Absent = a launch with `documents` is refused. */
  runDocumentsRoot?: string;
  /**
   * (DES-KNOWLEDGE-DATA-001 §9.1) The deps a unit in a project may see (the relay's own set), for an app's knowledge
   * queries and the knowledge summary. Absent (with `dataGate`) = knowledge queries read nothing (refused).
   */
  appsKnowledgeVisible?: (projectId: string) => Promise<string[]>;
  /** The registry's store, for the gate's switches route (`PUT /sources/:name/agents`). */
  mcpRegistryStore?: McpRegistryStore;
  /** The gate's read record (`GET /sources/:name/agent-queries`, `GET /runs/:id/data-use`). */
  sourceReads?: SourceReadLog;
  /** (DES-PM-001 §3.4) The tracker projector: links and addressed issues into estate, reconciled. */
  trackerProjector?: TrackerProjector;
  /** (DES-PM-001 §3.2) The issues each run's launch resolved through a registered PM source. */
  trackerAddresses?: TrackerAddresses;
  askServer?: AskServer;
  /** The broker's call records (DES-MCP-TOOLS-001 S7), the ones `GET /mcp/usage` folds; absent → 503. */
  mcpCalls?: McpCallRecordSource;
  /** crew#661 — the runs that launched with a skill gap before crew#935 (`AgentSession.skill_gaps`),
   *  hydrated from the trail. Absent = no run carries the field. */
  runSkillGaps?: RunSkillGapIndex;
  /** The live state-home classification (wicked-core#411 / crew#497) — `createServer` surveys the
   *  daemon state home at boot and hands the watch here; the routes re-survey on demand, report it
   *  on `/diagnostics.stateHome` + `/health.warnings`, and answer `POST /runs` 409 while a handed
   *  snapshot derives a state home with an entry the fence cannot classify. A directly-driven route
   *  set (tests) gets none: no survey, no warning, no gate — never a fabricated clean answer. */
  stateHome?: StateHomeWatch;
  /** The repo watcher (crew-0183): reported on `/diagnostics.repoWatch`; its own routes register beside it. */
  repoWatch?: { diagnostics(): Record<string, unknown> };
  /** The document ↔ run binding (wave 6, F-4R2-006) read off the interactive seams' handoff ledgers —
   *  `createServer` builds one over the four ledger sources; a directly-driven route set gets an
   *  EMPTY one (`document_id: null` on every run). */
  docRuns?: DocRunIndex;
  /** The registered test sets (wave 6, F-7R2-014) — `createServer` hydrates one from the trail and
   *  registers into it at each `qe-author-tests` run's terminal frame; a directly-driven route set
   *  gets a fresh, empty one. */
  testSets?: TestSetIndex;
  /** crew#619 — called when a run is launched with a `chatId`, to retain that chat's transcript
   *  until the run terminates. Absent in directly-driven route sets (tests). */
  linkChatRun?: (chatId: string, runId: string) => void;
  /** crew#642 — entity-count probe for the chat scope's `ownGraph` liveness check. Injectable so
   *  route tests never shell `wicked-estate` against mkdtemp fixtures. Absent = the dep carries
   *  its own default (shells `estate stats --db`). */
  entityCount?: (dbPath: string) => Promise<number>;
}

/** An Apps runtime always supplies project visibility; a route set without Apps needs neither. */
export type RuntimeDeps = RuntimeServices & ({
  /** DES-APPS-001 (K2a): the app store behind `/apps` and `POST /repos {create}`. `createServer` builds it over
   *  the state home's `daemon-apps.json` and the apps root; a directly-driven route set gets the routes only when it
   *  injects one (so a test never makes a repo under the real `~/.wicked/apps`). */
  apps: AppStore;
  appsVisibleSources: (projectId: string | null) => Promise<ReadonlySet<string>>;
} | { apps?: undefined; appsVisibleSources?: never });

/**
 * The daemon REST surface. Every endpoint is a thin wrapper over one adapter /
 * core-ts call (DES-STUDIO-001 §2). `session`/`phase` nouns are now `run`/`unit`.
 */
/**
 * `POST /chats` body (crew#165; `projectId` DES-PROJECT-001 §2.2; `repoRefs` + scope semantics
 * crew#502). Exported for the wire-contract drift guard (`tests/wire-contract.test.ts`).
 */
export const ChatOpenSchema = z.strictObject({
  chatId: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/).optional(),
  clis: z.array(z.string().min(1)).min(1).max(8).optional(),
  /** One repo in scope — the legacy spelling, merged into `repoRefs` (crew#502). */
  repoRef: z.string().min(1).optional(),
  /** The repos in scope, by registry id or name (crew#502). */
  repoRefs: z.array(z.string().min(1)).min(1).max(32).optional(),
  /** File the chat into a project (`crew.chat` membership) — and, with no `repoRefs`, scope it to
   *  every registered `crew.repo` member of that project (crew#502). */
  projectId: z.string().min(1).optional(),
  /** The scope the caller NAMES (studio#323 R4) — omitted ⇒ the legacy inference. Shape rules
   *  (which kinds need / refuse `projectId` / `repoRefs`) are the resolver's (`chat-scope.ts`). */
  scopeKind: z.enum(['system', 'everything', 'project', 'repo', 'repos', 'none']).optional(),
  /** (ASK-C1) The seat the operator chose as the primary agent; omitted ⇒ the engine picks at random. */
  primary: z.string().min(1).optional(),
  /** (api-types 0.137.0, DES-SYSTEM-CHAT) The page the chat was started on, for the history list. */
  startedOn: z.strictObject({ route: z.string().min(1).max(512), label: z.string().min(1).max(200) }).optional(),
  /** (api-types 0.141.0, crew#1157) The read-only workflow every turn runs (`analyze`); see
   *  `chat-workflow.ts`. Omitted ⇒ a plain chat. */
  workflow: z.string().min(1).max(64).optional(),
  /** (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §6.3) "Ask about this" on a document no open chat holds: seed the
   *  chat's repositories from the document's recorded binding, after an access check. */
  seedFromArtifact: z.string().max(200).optional(),
  /** (api-types 0.192.0, DES-CATALOG-002 §4.6) A `/` pick or a command with no chat open: the chat opens with this
   *  person-made proposal in it; its id and the proposal's derive from (the person, `requestId`). */
  seed: z.strictObject({
    card: z.string().trim().min(1).max(120),
    option: z.string().trim().min(1).max(80).nullable().optional(),
    depth: z.enum(['quick', 'standard', 'deep']).nullable().optional(),
    words: z.string().max(8000).optional(),
    source: z.enum(['pick', 'command']),
  }).optional(),
  requestId: z.string().trim().min(1).max(128).optional(),
  /** (api-types 0.192.0) What the client renders (`['job']`). */
  accepts: z.array(z.enum(['job', 'onboard', 'cut'])).max(4).optional(),
}).refine((b) => b.seed === undefined || (b.requestId !== undefined && b.chatId === undefined), {
  path: ['seed'],
  error: 'seed needs requestId and no chatId: the chat id derives from you and the request',
});

/**
 * The `singleSeat` disclosure (crew#641, hole closed in crew#650) — built in ONE place so the 201
 * and the 202 cannot drift.
 *
 * The property this field states is **"this chat has one seat; it cannot disagree with itself"**,
 * and that is true of every one-warm-seat chat. The first cut also required `refused.length > 0`,
 * so the case an operator is most likely to create — a chat deliberately opened with a single seat
 * — returned `ok: true` with no signal at all, which is the exact failure mode #641 was filed
 * about. It also made the 202 go quiet after a restart, when `refusedOf` no longer knows the
 * refusals, even though the chat is just as single-seated as it was a minute earlier.
 *
 * `refused` therefore rides along as EVIDENCE when there is any — it never decides whether the
 * caller is told.
 *
 * THREE states, not two (review of #658). The refusal list has a third possibility that `[]` cannot
 * express: this daemon does not KNOW. `chatScopes.refusedOf` answers `undefined` for a chat this
 * daemon did not open — the engine keeps the warm session across a restart, the in-memory index does
 * not — and the first cut collapsed that to `[]` with `?? []`, which made the 202 tell an operator
 * *"It was opened with a single seat — no other seat was refused"* about a chat that was opened with
 * two seats, one of which was refused. Both halves false, stated confidently. It is the same
 * distinction #651 got right for chat-promotion provenance (`.catch(() => null)`, never `[]`):
 * unreadable and empty are different answers, and only one of them may be asserted.
 *
 * TWO MOMENTS, and only one route witnessed each (third review of #658). `refused` describes the
 * daemon's record — what the OPEN (or the last re-seat) observed; `warmRoster` describes NOW. Any
 * sentence built from both fabricates the instant they diverge, and they diverge routinely: a seat
 * that blows its turn budget is RELEASED by the engine (`chat-turns.ts`), a re-seat clears an entry
 * from the record, a restart drops the record entirely. A chat opened with `['claude','opencode']`
 * — both warm, nothing refused, nothing unknown — whose `opencode` is later released would have been
 * told *"It was opened with a single seat — no other seat was refused"*: false in both halves, with
 * no `undefined` anywhere near it. So `at` names the moment the caller is asking about:
 *
 *   • `'open'` — the 201. This route just performed the open, so it is the ONLY one with standing to
 *     describe it: refusals known and empty ⇒ it may say the chat was opened with a single seat.
 *   • `'turn'` — the 202. It knows the roster NOW and the refusal record; it knows nothing about how
 *     the chat came to look like this. Refusals known and empty ⇒ it says NOTHING about opening.
 *     It still names refusals that are on record, and still says so when the record is unavailable —
 *     both are statements about the record it holds, not about a moment it did not see.
 *
 * `refusalsKnown` carries the known/unknown distinction for a machine reader, because `refused: []`
 * is exactly as ambiguous on the wire as the sentence was in prose.
 */
function singleSeatDisclosure(
  warmed: string,
  /** `undefined` = this daemon has no refusal record for the chat (it did not open it). */
  refused: ChatSeatRefusal[] | undefined,
  /** Which moment the caller is asking about — see the note above; only `'open'` may describe one. */
  at: 'open' | 'turn',
): {
  degraded: true;
  warmed: string;
  refused: ChatSeatRefusal[];
  refusalsKnown: boolean;
  message: string;
} {
  const known = refused !== undefined;
  const list = refused ?? [];
  const refusalClause =
    list.length > 0
      ? `Refused: ${list.map((r) => `${r.cliKey} (${r.reason})`).join('; ')}. `
      : known
        ? at === 'open'
          ? 'It was opened with a single seat — no other seat was refused. '
          : // A turn has no standing to say how the chat was opened: this seat may be the survivor of
            // a two-seat chat whose other seat was released mid-session. Say nothing.
            ''
        : 'This daemon holds no refusal record for this chat — it was opened before a restart — so ' +
          'whether another seat was refused is UNKNOWN: the empty refused[] means the record is gone, ' +
          'not that nothing was refused. ';
  return {
    degraded: true,
    warmed,
    refused: list,
    refusalsKnown: known,
    message:
      // "warm" on a turn: the claim is about the roster as it stands, not about how it got there.
      `This chat has one eligible seat (${warmed}); it cannot disagree with itself. ` +
      refusalClause +
      'The single-seat root cause is tracked as wicked-core#563; this chat makes it visible.',
  };
}

/** N1: why a post-hoc deliver answers 409 for a branch already on a non-GitHub origin. */
function pushedOnlyRefusal(runId: string, pushed: { branch: string; remote: string }): string {
  return (
    `run ${runId} is delivered as a pushed branch: ${pushed.branch} is on ${pushed.remote}, and no ` +
    'pull request can be opened there because that origin is not a GitHub host gh can resolve — ' +
    'open the pull/merge request on your forge; merge stays human'
  );
}

/** crew#2024: the run is parked and its log cannot be read now, so the daemon cannot tell which gate is open. Retryable. */
function gateHistoryUnreadableBody(err: RunHistoryUnreadable): { code: 'gate_history_unreadable'; error: string } {
  return { code: 'gate_history_unreadable', error: `Gate history is unavailable now: ${err.message}` };
}

/** crew#2024: whether a gate-of-record refusal is "the log cannot be read now" (a 503 every reader passes on). */
function isGateHistoryRefusal(held: { refusal: { code: number; body: unknown } } | object): held is { refusal: { code: 503; body: { code: 'gate_history_unreadable'; error: string } } } {
  return 'refusal' in held && (held.refusal as { body?: { code?: unknown } }).body?.code === 'gate_history_unreadable';
}

/** B8: the editor-conformance browser runtime crew provisions when a host has none (one per process). */
const editorConformanceRuntime = sharedConformanceProvisioner;

export function registerRoutes(
  app: FastifyInstance,
  adapter: CoreAdapter,
  gateCache: GateCache,
  elicitationCache: ElicitationCache,
  // Defaulted for the same reason: tests that drive this function directly get
  // the projects surface with no bus (events skipped) and a fresh index.
  projects: ProjectRoutesDeps = { bus: null, index: new MembershipIndex(), log: () => undefined },
  // Defaulted likewise — to a NOOP trail, deliberately: a directly-driven
  // route set (unit tests) must never write the operator's real
  // ~/.wicked-crew/audit.log or leave appends pending after close. The real
  // trail always arrives from `createServer`.
  security: SecurityDeps = { audit: AuditLog.noop(), authMode: 'off' },
  // Defaulted likewise: a directly-driven route set gets a fresh (all-active) health map and the
  // real OS opener — tests inject both through this seam.
  runtime: RuntimeDeps = {},
): RegisteredRoutes {
  // (DES-DEMO-RECORD-001 §3.7) The seams a demo launch reads to decide what the app may show a model, and whether
  // the engine records demos on the host at all. One object for the route and a chat's Demo video job.
  const demoDeps: DemoRouteDeps = {
    authRequired: security.authMode === 'required',
    // The throwaway Studio of a scratch recording stops when its demo run is over.
    runIsDone: async (runId: string) => { const v = await adapter.runView(runId); return v === undefined || ['completed', 'failed', 'cancelled'].includes(v.session.status); },
    engineRecordsDemos: async () => (typeof adapter.catalog === 'function' ? (await adapter.catalog()).some((e) => e.id === 'demo_record') : true),
    // (DES-DEMO-RECORD-001 §3.7) The sources a crew app reads, and whether agents may query each: a demo of an app
    // whose rows may not reach a model records with no model review.
    ...(runtime.apps !== undefined
      ? {
          // Every source any version of the app reads (the head, and every accepted version the page may serve):
          // the person's page picks its version, so the decision covers them all. `null` when the head spec
          // cannot be read (the decision then keeps the rows private).
          publishedSites: () => runtime.apps!.publishedSites(),
          appSources: async (slug: string) => {
            const store = runtime.apps!;
            const detail = await store.detail(slug);
            if (detail.spec === null || detail.spec === undefined) return null;
            const sourcesOf = (spec: unknown): string[] =>
              ((spec as { queries?: Array<{ source?: unknown }> } | null)?.queries ?? [])
                .map((q) => q.source)
                .filter((x): x is string => typeof x === 'string');
            const all = new Set(sourcesOf(detail.spec));
            for (const v of detail.versions) {
              try {
                for (const s of sourcesOf((await store.acceptedSpec(slug, v.version)).spec)) all.add(s);
              } catch (err) {
                // A version that was never accepted never runs against a source; anything else is unreadable.
                if ((err as { code?: unknown }).code !== 'not_accepted') return null;
              }
            }
            return [...all];
          },
        }
      : {}),
    ...(runtime.dataGate !== undefined
      ? {
          // The data gate's own predicate (DES-APPS-001 S5): the source on, query on, and the run's project in its
          // scope. A source the gate does not know keeps the rows private.
          agentQueryAllowed: async (source: string, projectId: string | null) => {
            const s = (await runtime.dataGate!.sources()).find((x) => x.name === source);
            return s !== undefined && agentMay(s.access, s, projectId, 'query');
          },
        }
      : {}),
  };
  const { audit } = security;
  // crew#1261: who rejected a proposal and why, as crew recorded it (`GET /proposals` returns it on the row).
  const proposalDecisions = new ProposalDecisionIndex(audit, (m) => app.log.warn(m));
  const seatHealth = runtime.seatHealth ?? new SeatHealthTracker();
  const deliveryFreeze = runtime.deliveryFreeze ?? new DeliveryFreeze();
  registerDeliveryFreezeRoutes(app, { freeze: deliveryFreeze, audit });
  const voice = runtime.voice ?? {
    service: new VoiceService({ dir: defaultVoiceDir() }),
    dashboard: (() => { try { return VoiceDashboardStore.under(crewStateHome()); } catch { return null; } })(),
  };
  // One store for the snooze routes and `GET /system`, which holds back the attention items snoozed (studio#1416).
  const deskSnoozes = new DeskSnoozes(audit);
  registerDeskSnoozeRoutes(app, { snoozes: deskSnoozes });
  registerVoiceRoutes(app, { voice: voice.service, tts: voice.tts ?? new TtsService({ dir: defaultVoiceDir() }), dashboard: voice.dashboard, audit });
  const voiceInputs = runtime.voiceInputs ?? new VoiceInjectInputs();
  const openWithOs = runtime.openWithOs ?? openWithSystemDefault;
  const signedIn = runtime.signedIn ?? signedInHeuristic;
  const retryIndex = runtime.retryIndex ?? new RetryIndex();
  const groupIndex = runtime.groupIndex ?? new GroupIndex();
  const runTimingIndex = runtime.runTimingIndex ?? new RunTimingIndex();
  const guidanceIndex = runtime.guidanceIndex ?? new GuidanceIndex();
  const chatScopes = runtime.chatScopes ?? new ChatScopeIndex();
  const chatTurns = runtime.chatTurns ?? new ChatTurnIndex();
  // DES-LEARN §3.3: the voice a chat in this project is told (the project's override, else the person's).
  const voiceFor = (projectId: string | null | undefined): { voice?: string } => {
    const v = runtime.personaVoice?.(projectId ?? null) ?? null;
    return v === null ? {} : { voice: v };
  };
  const askPaths = runtime.askPaths ?? new AskPathIndex();
  const answerSource = (chatId: string): AnswerSource => ({
    belongs: (id, pid) => runTimingIndex.chatIdFor(id) === chatId && runTimingIndex.fromProposalOf(id) === pid,
    run: (id) => adapter.runView(id),
    output: (unit) => adapter.workOutput(unit),
    matchesAttempts: async (id, outputs) => {
      // Use the same retained-attempt check as the output sheet. The review
      // does not apply to a transcript left over from an earlier attempt.
      if (typeof adapter.runEvents !== 'function') return false;
      const events = await adapter.runEvents(id).catch(() => null);
      if (!events || lostFrom(events).length) return false;
      return outputs.every(({ ord, text, attempt }) =>
        storedAttempt(capturedAttempts(events as unknown as Record<string, unknown>[], ord), text) === attempt);
    },
  });
  const ownedConversation = (records: Parameters<typeof withCompletedAnswer>[0], chatId: string, projectId: string | null, ask?: string) =>
    withCompletedAnswer(records, { chatId, projectId }, answerSource(chatId), ask);
  const chatTranscripts = runtime.chatTranscripts;
  const chatAttachments = runtime.chatAttachments ?? new ChatAttachmentStore();
  const chatHistory = runtime.chatHistory ?? (chatTranscripts !== undefined ? new ChatHistoryStore(chatTranscripts, chatAttachments) : null);
  // crew#1422: beside the history (its own folder: DELETE /chats/:id never removes a record).
  const seedRequests = chatHistory !== null ? new SeedRequestStore(join(dirname(chatHistory.dir), 'seed-requests')) : null;
  // DES-CHAT-ARTIFACTS-001 §14 (A2): what a chat can do with artifacts. Production: `proposals` on, and each operation
  // on once its slice registers its launcher (A3 create, A7 theme). The TEST configuration (§13 A2) turns every
  // operation's resolution on and registers a recording stub that starts nothing.
  const chatArtifactsStub = runtime.chatArtifactsStub === true;
  // A3: a real `create` exists whenever the draft seam can launch a proposal-bound draft (the launcher is registered
  // below, once the bridge pool exists). Production advertises it; the test configuration keeps the recording stub only
  // for the operations whose slices have not landed.
  const realCreate = runtime.docBindings !== undefined && runtime.launchBoundDraft !== undefined;
  // A7: a theme starts no run (§15.2), so its launcher is always real: studio applies the patch, Go records it.
  // A5: a real `refine` exists whenever the chat seam can launch a proposal-bound refine (its launcher is registered
  // below, beside `create`).
  const realRefine = runtime.docBindings !== undefined && runtime.launchBoundRefine !== undefined;
  const stubOps: import('../core/types.js').ArtifactProposalKind[] = [
    ...(realCreate ? [] : ['create' as const]),
    ...(realRefine ? [] : ['refine' as const]),
    'demo',
  ];
  const chatArtifactFlags: import('../core/types.js').ChatArtifactsCapabilities = chatArtifactsStub
    ? { context: true, instructions: true, proposals: true, create: true, refine: true, theme: true, demo: true, stub: true, stubOps, onboard: true, cutInView: true, cut: true }
    : { context: true, instructions: true, proposals: true, create: realCreate, refine: realRefine, theme: true, demo: false, onboard: true, cutInView: true, cut: true };
  const proposalLaunchers = new LaunchOnceRegistry();
  const discoveredModels = new DiscoveredModelCatalog();
  const authorModelsOnDisk = new AuthorModelStore(join(crewStateHome(), 'interactive-edits', '_author-models', 'models.json'));
  proposalLaunchers.register('theme', new ThemeLauncher());
  // studio#1140 (a): Go on a cut card posts its frozen ops to the video tool's recut (real in the test configuration
  // too: it starts no run, and the video tool is the authority on every change).
  proposalLaunchers.register('cut', new CutLauncher({ bridgeFor: (projectId) => cutBridgeFor(projectId) }));
  // crew-0182: what an onboard card is resolved and its Go is checked against (one set of reads for both).
  // crew#1744: the one `git_url` reader (GET /repos, the repo search; the daemon hands the review service the same).
  const repoOrigins = runtime.repoOrigins ?? new RepoOrigins();
  const onboardReads = {
    projects: async () => (await adapter.projectList()).filter((p) => p.id !== DEFAULT_PROJECT_ID && p.status !== 'archived').map((p) => ({ id: p.id, name: p.name })),
    repos: () => adapter.listRepos(),
    projectRepoRefs: async (projectId: string) => (await adapter.projectMembers(projectId)).filter((m) => m.member_kind === 'crew.repo').map((m) => m.member_ref),
    checkoutOf: (name: string) => homeless(join(wickedWorkRoot('repos'), name)),
    occupant: async (name: string): Promise<string | null> => {
      const dir = join(wickedWorkRoot('repos'), name);
      if (!existsSync(join(dir, '.git'))) return existsSync(dir) ? '' : null;
      return (await originOf(dir)) ?? '';
    },
  };
  // Go on an onboard card is `POST /repos {gitUrl, projectId}`'s own body (`registerAndOnboard`, below), its clone held
  // to https and ssh whatever git's `insteadOf` rewrites say.
  proposalLaunchers.register('onboard', new OnboardLauncher({
    ...onboardReads,
    sessions: () => adapter.sessions(),
    // crew#1694: the one project create, as `POST /projects` makes it (bus event, audit line, charter).
    createProject: async (name, actor) => createProjectRecorded(adapter, projects, audit, actor, { name }),
    register: (data, ctx) => registerAndOnboard(data, { actor: ctx.actor, runId: ctx.runId, gitProtocols: CHAT_GIT_PROTOCOLS, log: { warn: (o, m) => app.log.warn(o as object, m) } }),
    attach: async (projectId, repoId, actor) => {
      await attachRepoToProject(adapter, projects, { projectId, repoId, actor, attachedBy: 'studio' });
    },
    // The onboarding run's filing (as recordOnboardingLaunch files it), idempotent: a Go again after a crash files it.
    fileRun: async (projectId, runId, actor) => {
      const { member, created } = await adapter.projectMemberAttach(projectId, 'crew.run', runId, { onboarding: true }, actor.id);
      projects.index.set(runId, projectId);
      if (created) {
        projects.bus?.emit(
          MEMBERSHIP_ATTACHED,
          { project_id: projectId, member: { kind: 'crew.run', ref: runId }, actor: actor.id },
          membershipAttachedKey(projectId, 'crew.run', runId, member.attached_at),
        );
      }
    },
  }));
  /** (DES-CATALOG-002 §4.6) Job proposals in a chat: on wherever chat proposals are. */
  const chatJobProposalsOn = chatArtifactFlags.proposals;
  if (chatArtifactsStub) {
    // Under the registered `chats` entry (a new top-level state-home entry would make core refuse every launch), and
    // not a `.jsonl` there (the boot sweep clears orphaned transcripts by that suffix).
    const stub = new RecordingStubDispatcher(join(crewStateHome(), 'chats', 'proposal-stub', 'dispatches.ndjson'));
    for (const kind of stubOps) proposalLaunchers.register(kind, stub);
  }
  const deliveryIndex = runtime.deliveryIndex ?? new DeliveryIndex();
  // Wave 6: the doc↔run binding and the registered test sets — `createServer` injects the real
  // ones; a directly-driven route set gets an empty index (every run `document_id: null`, no sets).
  const docRuns = runtime.docRuns ?? new DocRunIndex(() => []);
  const testSets = runtime.testSets ?? new TestSetIndex();
  const worktreeExists = runtime.worktreeExists ?? ((p: string) => existsSync(p));
  const vacuityProbes: VacuityProbes = {
    worktreeExists,
    worktreeIsClean: runtime.worktreeIsClean ?? gitWorktreeIsClean(),
    runBranchIsEmpty:
      runtime.runBranchIsEmpty ??
      gitRunBranchIsEmpty(async (repoRef) => {
        const repos = await adapter.listRepos();
        return repos.find((r) => r.id === repoRef)?.root_path;
      }),
  };
  // The background layer that owns the git probes above (GET /runs p99): the run DTOs read it,
  // the daemon's sweep/warm feed it. The default (a directly-driven route set) is COLD and
  // unstarted — no background timer under a unit test, reads degrade to the stat-only
  // tri-state — while `createServer` injects a started one over the production probes.
  // Def-awareness (crew#481 / D-14): the ONE predicate the run DTOs' cache, the campaigns rollup and
  // the resume 409 classify from. A fake adapter with no registry (`listWorkflows` absent) resolves
  // no def ⇒ `runCanDeliver(view, null)` ⇒ candidate — byte-for-byte today's read.
  const canDeliver =
    runtime.canDeliver ??
    canDeliverResolver(
      () => (typeof (adapter as Partial<CoreAdapter>).listWorkflows === 'function' ? adapter.listWorkflows() : []),
      (m) => app.log.warn(m),
    );
  const deliveryResolver = runtime.deliveryResolver;
  /** crew#851: await the shared resolution for every served view still inside the completion
   *  window — BOUNDED (`READ_PATH_SETTLE_MS`): a hung engine read costs this poll the bound, not
   *  the request; the run falls through to its stat-derived label until the read lands. */
  const settleDeliveries = async (views: SessionView[]): Promise<void> => {
    if (deliveryResolver === undefined) return;
    await deliveryResolver.settle(views, runtime.deliverySettleMs);
  };
  // crew#985: terminal runs with no `run.ended` entry are dated from the engine's event log before
  // the DTO is assembled (read-only; once per run, kept across starts: crew#1880, `backfillEnded`).
  const backfillEndedAt = async (views: readonly SessionView[]): Promise<void> => {
    // crew#1880: the adapter answers from facts kept across starts and one log read shared with the identity.
    if (typeof (adapter as Partial<CoreAdapter>).runEndedFact === 'function') {
      await runTimingIndex.backfillEnded(views, (view) => adapter.runEndedFact(view));
      return;
    }
    if (typeof adapter.runEvents !== 'function') return;
    await runTimingIndex.backfillEndedFromEvents(views, (id) => adapter.runEvents(id));
  };
  const deliveryCache =
    runtime.deliveryCache ??
    new DeliveryDerivationCache({
      listViews: () => adapter.sessionsDetail(),
      viewOf: (id) => adapter.runView(id),
      probes: vacuityProbes,
      isDelivered: (runId) => deliveryIndex.isDelivered(runId),
      canDeliver,
    });
  const deliverExec = runtime.deliverExec ?? runDeliverScript;
  // crew#524: the deliver phase's script asks THIS daemon for the run-derived PR text, and the PR
  // body links the run here — so the adapter learns the bound origin lazily (the server has not
  // listened yet when routes register). Guarded: directly-driven route sets hand in fakes.
  if (typeof (adapter as Partial<CoreAdapter>).setDeliverApiOrigin === 'function') {
    adapter.setDeliverApiOrigin(() => boundOrigin(app.server.address()));
  }
  const reprovisionWorktree = runtime.reprovisionWorktree ?? gitReprovisionWorktree;
  // The estate MCP client behind `/proposals*` AND `/memory*` (DES-MEM-FACETED-001) — one seam. The
  // default is the real spawn-per-call `wicked-estate-mcp` client; route tests inject a stub so no
  // process is ever spawned.
  const announceShared = (frame: SharedChangedFrame): void => runtime.broadcast?.(frame as unknown as CoreEvent);
  const plainEstateTool = runtime.callEstateTool ?? callEstateTool;
  const estateTool = announcingEstate(plainEstateTool, announceShared);
  // DC-S4a: decision capture over the structured hosts (gate note, elicitation, inject). Words are
  // recorded post-commit, off the request path, and only from a human actor (decisions/ingest.ts).
  const decisions: DecisionService | null =
    runtime.decisionLedger !== undefined
      ? new DecisionService({
          ledger: runtime.decisionLedger,
          mode: runtime.decisionsMode ?? resolveDecisionsMode(),
          authMode: security.authMode,
          estateTool: plainEstateTool,
          announce: announceShared,
          adapter,
          audit,
          emit: runtime.decisionsEmit ?? null,
          ...(runtime.broadcast !== undefined
            ? { broadcast: (frame) => runtime.broadcast?.(frame as unknown as CoreEvent) }
            : {}),
          log: (m) => app.log.warn(m),
        })
      : null;
  // Owner-only chats: the typed words of a chat turn (and a decision taken in a chat's own run) are its opener's only.
  if (decisions !== null) {
    registerDecisionRoutes(app, decisions, (req, record) => decisionVisibleTo({
      authMode: () => security.authMode,
      runHidden: (runId) => runHiddenFrom(req, runId),
      chatHistory: () => chatHistory,
    }, record, actorOf(req).id), () => security.authMode === 'required');
  }
  // DC-S4b: the studio chat host. The recorder writes the transcript's `decisions` record and the
  // `chatDecisions` frame, so without the store or the /ws fan-out there is no chat host at all.
  // DC-S7: considered · set aside · cited (unchecked) for chat turns and run units, and how the
  // seats learn the rules (the statement at open, a disclosed preface on the next send after a rule
  // lands). Fail-soft on an engine or a stub without the rule reads.
  const considerations = new ConsiderationService({
    adapter,
    ...(runtime.decisionLedger !== undefined ? { ledger: runtime.decisionLedger } : {}),
    // Use the transcript the operator is reading. Once a chat ends its live
    // file goes away, but /messages still serves the retained history. The
    // operator and owner checks run before this lookup on the HTTP route.
    transcripts: {
      read: id => chatHistory?.messages(id) ?? chatTranscripts?.read(id) ?? [],
    },
    projectOf: (id) => projects.index.projectOf(id),
    emit: runtime.decisionsEmit ?? null,
    log: (m) => app.log.warn(m),
  });
  // EP-C1 (DES-artifact-editor-plugins §9.1): the editor registry — first-party editors discovered
  // in studio's bundle, installed pack editors and the flags in `daemon-editors.json` — and its
  // routes. A pack installs after garden's gate AND crew's own conformance run (garden's runner
  // against this daemon's conformance host page, at the URL the daemon exported at boot).
  const editorRegistry = new EditorRegistry({
    ...(runtime.editorsStateHome !== undefined ? { stateHome: runtime.editorsStateHome } : {}),
    ...(runtime.studioRoot !== undefined ? { studioRoot: runtime.studioRoot } : {}),
    log: (m) => app.log.warn(m),
  });
  // (DES-EDITOR-CONFORMANCE-HOST) An editor-plugin run's conformance step runs on this host under crew's runtime:
  // start making it when such a run starts, so it is ready when the build is done.
  if (runtime.editorConformance === undefined && typeof (adapter as { onLaunch?: unknown }).onLaunch === 'function') {
    const root = conformanceRuntimeRoot();
    const off = adapter.onLaunch(editorPluginLaunchListener({
      provision: editorConformanceRuntime,
      log: (m) => app.log.warn(m),
      managed: venvPython(conformanceVenvDir(root)),
      ready: () => conformanceRuntimeReady(root),
      workflowOf: async (runId) => {
        const events = await adapter.runEvents(runId);
        const started = events?.find((e) => e.type === 'sessionStarted') as { workflowId?: unknown } | undefined;
        return typeof started?.workflowId === 'string' ? started.workflowId : undefined;
      },
    }));
    app.addHook('onClose', async () => {
      off();
    });
  }
  // The seat-token tripwire's probe (F37 §6.4; crew#1890), shared by the editor writes and the skills writes.
  const seatProbe = runtime.editorUnitTokenProbe !== undefined ? runtime.editorUnitTokenProbe : unitTokenProbe(CoreAdapter.estateScopeResolver());
  registerEditorRoutes(app, {
    registry: editorRegistry,
    adapter,
    broadcast,
    // crew#1703: a pack's skills join the daemon skills root and are published as POST /skills/publish does; its
    // blocks become presets in the engine's store, checked against its phase catalog.
    skills: runtime.skills === undefined ? null : packSkillsPort(runtime.skills),
    presets: adapter,
    packCheck: runtime.packCheck ?? gardenPackCheck(discoverLivePlugin()?.path ?? null),
    conformance: runtime.editorConformance ?? engineConformance({ provision: editorConformanceRuntime }),
    // F37: the §6.4 tripwire on the editor writes asks the engine whether a bearer is a governed unit's token.
    ...(seatProbe !== undefined ? { isUnitToken: seatProbe } : {}),
    log: (m) => app.log.warn(m),
  });
  // DES-APPS-001 §7.6 (K2a): the app store's routes, when this daemon has a store.
  // (K2b) The executor: queries of an accepted version run for real (DES §7.2), crew-source reads in process.
  // (DES-KNOWLEDGE-DATA-001 §9.1) What an app's knowledge query reads: the gate's registry, the app's project's
  // visible set, estate (this daemon's stores) and the engine's rules. Absent pieces = no knowledge query runs.
  const appsKnowledge: AppKnowledgeDeps | undefined =
    runtime.dataGate !== undefined && runtime.appsKnowledgeVisible !== undefined
      ? {
          sources: () => runtime.dataGate!.sources(),
          visible: runtime.appsKnowledgeVisible,
          // Each estate call of an app's read is bounded by the read's own deadline (10 s), not the operator client's 30 s.
          estate: runtime.callEstateTool ?? ((tool, args) => callEstateTool(tool, args, { timeoutMs: STATEMENT_DEADLINE_MS })),
          rules: () => adapter.listConformanceRules(),
        }
      : undefined;
  const appsExecutor =
    runtime.apps !== undefined
      ? new AppExecutor({
          store: runtime.apps,
          registry: runtime.mcp ?? null,
          visibleSources: runtime.appsVisibleSources,
          ...(appsKnowledge !== undefined ? { knowledge: appsKnowledge } : {}),
          projectOf: (slug) => runtime.apps!.projectOf(slug),
          crewInject: async (r) => {
            const res = await app.inject({ method: r.method, url: r.url, headers: r.headers });
            return { statusCode: res.statusCode, body: res.body };
          },
          viewerOf: runtime.appsViewerOf ?? localViewerOf,
        })
      : undefined;
  // (K2b) The write path: grants, records, API actions and Postgres row writes (DES §7.3, §7.4, §9.4).
  const appsWritePath =
    runtime.apps !== undefined && runtime.appsActions !== undefined
      ? new AppWritePath({
          store: runtime.apps,
          actions: runtime.appsActions,
          registry: runtime.mcp ?? null,
          visibleSources: runtime.appsVisibleSources,
          projectOf: (slug) => runtime.apps!.projectOf(slug),
          audit,
          viewerOf: runtime.appsViewerOf ?? localViewerOf,
          ...(appsExecutor !== undefined ? { executor: appsExecutor } : {}),
        })
      : undefined;
  const appsStages =
    appsWritePath !== undefined && runtime.appsStages !== undefined
      ? new AppStageService({
          stages: runtime.appsStages,
          ...(runtime.appsLineage !== undefined ? { lineage: runtime.appsLineage } : {}),
          basis: (slug, action, version) => appsWritePath.stageBasis(slug, action, version),
          headVersion: async (slug) => (await runtime.apps!.detail(slug)).head.version,
          audit,
          review: {
            requirement: async () => writeReviewRequirementFromEnv(process.env),
            authorsOf: (slug) => runtime.apps?.authorSeats(slug) ?? null,
            // The review packet's allow-list: the person's own request behind this version, and what the named action is.
            originOf: async (slug, version, action) => {
              const origin = runtime.apps?.turnOriginOf(slug, version) ?? null;
              let actionFacts: StageReviewInput['actionFacts'] = null;
              try {
                const files = await runtime.apps?.acceptedFiles(slug, version ?? 0);
                const a = files?.files.spec.actions.find((x) => x.id === action);
                if (a !== undefined) actionFacts = actionFactsOf(a);
              } catch {
                actionFacts = null;
              }
              return { request: origin === null ? null : origin.message, actionFacts };
            },
            // The real reviewer: a read-only run on a verified seat that did not build the app. It exists only on an engine that can
            // launch, register and read runs; otherwise a required review reports itself unavailable with the way out.
            ...(typeof adapter.registerWorkflow === 'function' && typeof adapter.launchRun === 'function' && typeof adapter.runView === 'function' && typeof adapter.cancelRun === 'function'
              ? {
                  reviewer: new RunStageReviewer({
                    engine: adapter as unknown as ReviewEngine,
                    roster: async () => {
                      await rosterWithStanding.ready?.();
                      const json = benchUnverifiedForApps(JSON.stringify(launchRosterNaming(rosterWithStanding({ launch: true }), undefined)), APPS_PUBLISH_MIN_OTHERS);
                      const parsed: unknown = JSON.parse(json);
                      return Array.isArray(parsed) ? parsed : [];
                    },
                  }),
                  receiptOf: async (runId: string) => receiptFromView(await adapter.runView(runId)),
                }
              : {}),
          },
          ...(runtime.apps !== undefined && runtime.appsActions !== undefined
            ? { apply: stageApplyOver({ writePath: appsWritePath, actions: runtime.appsActions, store: runtime.apps, ...(appsExecutor !== undefined ? { executor: appsExecutor } : {}) }) }
            : {}),
        })
      : undefined;
  if (runtime.apps !== undefined) {
    registerAppRoutes(app, {
      store: runtime.apps,
      audit,
      publish: {
        engine: adapter,
        roster: async () => {
          await rosterWithStanding.ready?.();
          // (crew#2237) A publish's forced QE step is never handed a seat that was never signed in while one other seat can take it.
          return benchUnverifiedForApps(JSON.stringify(launchRosterNaming(rosterWithStanding({ launch: true }), undefined)), APPS_PUBLISH_MIN_OTHERS);
        },
        // (crew#2237) A publish takes stand-ins like an Apps turn (crew#2260): the saved consent rides the launch.
        standIns: async () => {
          if (typeof adapter.supportsStandIns !== 'function' || !adapter.supportsStandIns()) return null;
          const saved = await Promise.resolve().then(() => adapter.getSettings()).catch(() => undefined);
          const consent = consentFor(false, saved?.standInReview, 'apps publish', Date.now(), saved?.standInConsent);
          return consent === null ? {} : { consent };
        },
        registry: runtime.mcp ?? null,
        visibleSources: runtime.appsVisibleSources,
        projectOf: (slug) => runtime.apps!.projectOf(slug),
        grantOf: (slug, action) => appsWritePath?.getGrant(slug, action) ?? null,
      },
      ...(appsExecutor !== undefined ? { executor: appsExecutor } : {}),
      ...(appsWritePath !== undefined ? { writePath: appsWritePath } : {}),
      ...(appsStages !== undefined ? { stages: appsStages } : {}),
      ...(runtime.appsLineage !== undefined ? { lineage: runtime.appsLineage } : {}),
      ...(runtime.appsConversationApps !== undefined ? { conversationApps: runtime.appsConversationApps } : {}),
      ...(runtime.appsVerifyUnitToken !== undefined ? { verifyUnitToken: runtime.appsVerifyUnitToken } : {}),
      ...(typeof adapter.projectsSupported === 'function' && adapter.projectsSupported()
        ? { projectExists: async (id: string) => (await adapter.projectGet(id)) !== null }
        : {}),
    });
  }
  const chatRecorder: ChatDecisionRecorder | null =
    decisions !== null && chatTranscripts !== undefined && runtime.broadcast !== undefined
      ? new ChatDecisionRecorder({
          service: decisions,
          transcripts: chatTranscripts,
          broadcast: runtime.broadcast,
          projectOf: (chat) => projects.index.projectOf(chat),
          onTurnRecorded: (chat, turnId) => considerations.onChatTurn(chat, turnId),
          log: (m) => app.log.warn(m),
        })
      : null;
  /** Repo root for a repo ref, from the registry — shared by the reprovision path below. */
  const repoRootOf = async (repoRef: string): Promise<string | undefined> =>
    (await adapter.listRepos()).find((r) => r.id === repoRef)?.root_path;
  /** (crew#1792) The push identity a repository's PR reads run as: its pin or the setting, else `GH_ACCOUNT` (the
   *  deliver-target route's own resolution). Settings that cannot be read leave it to `GH_ACCOUNT`. */
  const readIdentityOf = (repoRef: string) => async (): Promise<string | null> => {
    let configured = '';
    try {
      configured = deliverIdentityFor(await adapter.getSettings(), repoRef).login;
    } catch {
      configured = '';
    }
    return pushIdentityOf(configured);
  };
  /** The lookups a review-change exclusion reads (the launch and the job proposal read the same ones, CJ13). */
  const reviewChangeDeps = (repoRef: string, repoRoot: string): ReviewChangeDeps => ({
    repoRef,
    repoRoot,
    views: () => adapter.sessionsDetail(),
    deliveredUrl: (id) => deliveryIndex.urlFor(id),
    pushed: (id) => deliveryIndex.pushedFor(id),
    deliveredCommit: (id) => deliveryIndex.commitFor(id),
    revisesPr: (id) => retryIndex.revisesPrFor(id),
    gh: pinnedGhExec(readIdentityOf(repoRef), runtime.reviewChange?.gh ?? defaultGhExec),
    // crew#1804: a branch or commit target's fetch runs as the deliver identity too, like the deliver script's `_gnet`.
    git: pinnedGitExec(readIdentityOf(repoRef), runtime.reviewChange?.git ?? (async (args, cwd, env) => {
      try {
        return { ...(await execCapped('git', args, { cwd, timeout: 5_000, ...(env !== undefined ? { env: { ...process.env, ...env } } : {}) })), code: 0 };
      } catch (err) {
        // Only exit 1 proves non-membership; preserve it separately from lookup failures.
        const code = (err as { code?: unknown }).code;
        return { code: typeof code === 'number' ? code : null, stdout: '', stderr: message(err) };
      }
    }), runtime.reviewChange?.gh ?? defaultGhExec),
  });
  /** DES-L9: PR number → head branch, through `gh pr view` as the repository's push identity (crew#1792) unless the
   *  runtime injected an answerer. */
  const resolvePullRequest = async (repoRoot: string, number: number, repoRef: string): Promise<PullRequestResolution> => {
    if (runtime.resolvePullRequest !== undefined) return runtime.resolvePullRequest(repoRoot, number);
    const forgeHosts = await declaredForgeHosts();
    // (crew#2105) An Azure DevOps pull request is read with the origin's connection first, as the delivery pushes.
    const adoConnection = await adoConnectionFor(await readDeliverOriginUrl(repoRoot).catch(() => null), forgeHosts);
    return resolvePullRequestViaGh(repoRoot, number, pinnedGhExec(readIdentityOf(repoRef)), undefined, forgeHosts, undefined, adoConnection);
  };
  /** (crew#2105) The Azure DevOps connection for an origin, from this daemon's own sources. */
  const adoConnectionFor = (originUrl: string | null, forgeHosts: ForgeHost[] | null): Promise<AdoConnection | null> =>
    adoDeliverConnection(originUrl, forgeHosts, runtime.mcpRegistryStore !== undefined ? () => runtime.mcpRegistryStore!.read() : undefined);
  /** (crew#2011) The operator-declared forge hosts. (crew#2032) `null` = unknown: a settings read that cannot establish
   *  them, or fails outright, never reads as "none declared" (a delivery to a host that is not built in refuses). */
  const declaredForgeHosts = async (): Promise<ForgeHost[] | null> => {
    try {
      return await adapter.declaredForgeHosts();
    } catch {
      return null;
    }
  };
  /** crew#627: the intent's linked issues, read under the daemon's identity at launch. */
  /** (DES-PM-001 §3.2) A project's live `crew.repo` members, for a tracker set. */
  const repoMembersOf = async (projectId: string): Promise<string[]> => (await adapter.projectMembers(projectId)).filter((m) => m.member_kind === 'crew.repo').map((m) => m.member_ref);
  /** (Q-PM5) With a PM source registered, its system's refs resolve only through the launch's tracker set. */
  const pmIssueReader = async (projectId: string | null, repoRef: string | null): Promise<PmLinkedIssueReader | undefined> => {
    const gate = runtime.dataGate;
    if (gate === undefined) return undefined;
    const entries = await gate.pm.entries();
    if (entries.length === 0) return undefined;
    return { ...pmRegistered(entries), read: (refs) => readPmIssues(gate.pm, entries, { projectId, repoId: repoRef }, repoMembersOf, refs, () => gate.pm.entries()) };
  };
  const readLinkedIssues =
    runtime.resolveLinkedIssues ??
    (async (p: string, root: string | undefined, ref: string | undefined, exclude?: readonly string[], projectId?: string | null) =>
      resolveLinkedIssues(p, root, ref, undefined, exclude, await pmIssueReader(projectId ?? null, ref ?? null)));
  /** crew#550 P-7: the follow-ups the run's evaluator units flagged, read from their captured output.
   *  A unit whose output cannot be read contributes nothing (the section then says what WAS read);
   *  an adapter without transcripts (a directly-driven route set) reads as "not read" — absent. */
  const evaluatorFollowUps = async (view: SessionView): Promise<string[] | undefined> => {
    if (typeof adapter.workOutput !== 'function') return undefined;
    const evaluators = view.units.filter((u) => u.role === 'evaluator').sort((a, b) => a.ord - b.ord);
    const out: string[] = [];
    for (const u of evaluators) {
      let text: string | null = null;
      try {
        text = await adapter.workOutput(coreUnitId(view.session.id, u));
      } catch {
        text = null;
      }
      if (text === null) continue;
      for (const x of extractFollowUps(text)) if (!out.includes(x)) out.push(x);
    }
    return out.slice(0, FOLLOW_UPS_MAX);
  };
  /** crew#860: the creator and evaluator seats' final reports (and the recipe exit codes they
   *  pasted), read from their captured output for the PR body's done-when evidence. Absent when
   *  the adapter keeps no transcripts — the body then says the output could not be read. */
  const seatReports = async (view: SessionView): Promise<DeliverReportFact[] | undefined> => {
    if (typeof adapter.workOutput !== 'function') return undefined;
    const read = adapter.workOutput.bind(adapter);
    return reportsFromOutputs(view, (u) => read(coreUnitId(view.session.id, u)));
  };
  // The run-DTO joins (DES-UX-001 §8.2/§8.3, DES-UX-002 §7.2): `project_id` from the membership
  // record — `null` = genuinely unfiled, so the field is ALWAYS present on served runs —
  // `retry_of` from the lineage index and `guidance` from the guidance index, each set only
  // when known (absent, never null, spells "not a retry" / "no note"). `delivery` (crew#393,
  // api-types 0.18.0) is DERIVED on every served run — delivered from the index (CREW-UX-8's
  // durable record), stranded from the run record + a worktree stat, none otherwise — so a
  // completed code run whose work is sitting unlifted in its worktree is VISIBLE on the wire,
  // legacy records included. The would-be-stranded runs are further split (crew#311): a
  // completed run whose worktree carries NO contribution at all reads `'vacuous'` — units all
  // "done" with nothing produced must be LOUD on the wire, never silently green. The vacuity
  // split's git probes run in the BACKGROUND (delivery-cache.ts — GET /runs p99): DTO assembly
  // reads the cache and degrades to the stat-only stranded/none label for at most one sweep
  // tick on a miss, so the list fan-out never spawns git.
  // Applied at DTO assembly on exactly the two endpoints that serve the run DTO
  // (GET /runs + GET /runs/:id); the internal sessionsDetail() consumers are untouched.
  // crew#418/#432: a `failed` run whose ONLY failure was a recoverable deliver LIFT failure (a
  // rebase conflict, non-fast-forward, or auth/transport/remote push rejection) is
  // reinterpreted on the wire as `completed` + `delivery: 'stranded'` — recoverable, not a hard
  // failure. The engine's durable record stays `failed` (audit trail); this is a wire derivation,
  // exactly like `delivery` itself, applied at the SAME three terminal-status decision points so
  // the run reads consistently across GET /runs(/:id), resume, and POST /runs/:id/deliver. The
  // deliver unit stays `rejected` with its marker-bearing `denial_reason`, so WHY it stranded is
  // still on the wire.
  //
  // Returns whether this run IS such a strand — the caller uses it for a BRANCH-based `'stranded'`
  // read: the engine reaps a failed-deliver run's worktree once the deliver phase has committed
  // the work (a clean tree), so the work lives on the `wicked/<id>` branch, not the worktree — the
  // worktree-stat derivation would read `'none'` (and flicker as the async reap lands). The
  // lift-conflict marker is proof the branch carries the work (the deliver script verified it was
  // ahead of the default branch before it ever attempted the rebase), so the read is a STABLE
  // `'stranded'` regardless of whether the worktree survived. Idempotent: a second call sees the
  // already-flipped `completed` and returns false, so the flip never re-fires.
  const normalizeStranded = (view: SessionView): boolean => {
    const conflictStrand = isDeliverConflictStranded(view); // true only while status === 'failed'
    if (conflictStrand) view.session.status = 'completed';
    return conflictStrand;
  };
  /** The run's delivery state, honest by construction (crew#393/#311/#418): a recorded PR wins
   *  (`'delivered'`); else a lift-conflict strand reads `'stranded'` from the branch; else the
   *  delivery-derivation CACHE (a background-derived stranded / vacuous / none — GET /runs p99).
   *  A cache miss answers the stat-only tri-state (one existsSync, the pre-crew#311 label) for
   *  at most one sweep tick; the request path never spawns git and never awaits a derivation. */
  const resolveDelivery = (view: SessionView, conflictStrand: boolean): DeliveryState => {
    const url = deliveryIndex.urlFor(view.session.id);
    if (url !== undefined) return { delivery: 'delivered', deliverUrl: url };
    // N1: a branch pushed to a non-GitHub origin IS the delivery — never 'stranded'.
    const pushed = deliveryIndex.pushedFor(view.session.id);
    if (pushed !== undefined) return pushedState(pushed);
    if (conflictStrand) return { delivery: 'stranded' };
    return deliveryCache.read(view);
  };
  const decorateRun = (view: SessionView): SessionView => {
    const conflictStrand = normalizeStranded(view);
    const powerWait = powerWaitOf(view.session);
    if (powerWait !== null) view.session.person_needed = powerWait;
    else delete view.session.person_needed;
    // Seam X2: what the run IS — the adapter attaches it from the engine's record; a view from a
    // directly-driven adapter gets it resolved from its record here, so it is always served.
    view.session.run_identity = wireIdentity(runIdentityOf(view));
    view.session.project_id = projects.index.projectOf(view.session.id) ?? null;
    // Wave 6 (F-4R2-006): the interactive document this run answered, from the seams' handoff
    // ledgers — `null` = genuinely not a document run, so the field is ALWAYS present on served runs.
    view.session.document_id = docRuns.documentOf(view.session.id) ?? null;
    // api-types 0.113.0 (operator ruling 2026-10-12): the run's short job title, derived here from its
    // own problem (pure, `job-title.ts`) so every skin shows the same one; the full text stays `problem`.
    view.session.title = runJobTitle(view.session.problem, runTimingIndex.envelopeOf(view.session.id));
    const retryOf = retryIndex.retryOfFor(view.session.id);
    if (retryOf !== undefined) view.session.retry_of = retryOf;
    // wicked-studio#27 (api-types 0.19.0): the launch-time group attach, from the same durable
    // trail record as lineage. ABSENT when ungrouped — never null.
    const attach = groupIndex.attachOf(view.session.id);
    if (attach !== undefined) {
      if ('campaignId' in attach) view.session.campaign_id = attach.campaignId;
      else view.session.group_label = attach.label;
    }
    const guidance = guidanceIndex.guidanceFor(view.session.id);
    if (guidance !== undefined) view.session.guidance = guidance;
    // crew#661: the declared skills this run's phases ran WITHOUT (degrade-and-disclose) — ABSENT when none.
    const skillGaps = runtime.runSkillGaps?.gapsFor(view.session.id);
    if (skillGaps !== undefined) view.session.skill_gaps = skillGaps;
    // Run launch time (home command-center run metrics): unix SECONDS from the `run.launched`
    // audit entry, ABSENT when the daemon has no launch record for this run (onboarding/campaign
    // runs launched off POST /runs, pre-field runs) — never fabricated, so a bucketed KPI can
    // exclude an undated run rather than dating it with a false now.
    const createdAt = runTimingIndex.createdAtFor(view.session.id);
    if (createdAt !== undefined) view.session.created_at = createdAt;
    // `ended_at` (crew#496 / studio#230; api-types 0.38.0): the same posture from the `run.ended`
    // entry the daemon records at the run's terminal frame — ABSENT when it has none.
    const endedAt = runTimingIndex.endedAtFor(view.session.id);
    if (endedAt !== undefined) view.session.ended_at = endedAt;
    // crew#632: launch surface and caller identity — served ABSENT when absent, never null.
    const channel = runTimingIndex.channelFor(view.session.id);
    if (channel !== undefined) view.session.channel = channel;
    const launchActor = runTimingIndex.launchActorFor(view.session.id);
    if (launchActor !== undefined) view.session.launch_actor = launchActor;
    const state = resolveDelivery(view, conflictStrand);
    view.session.delivery = state.delivery;
    // crew#1667: read only the authored card (core#686); descriptions include operator intent.
    const authorUnit = view.units.find(isDeliverUnit);
    const deliverAuthor = authorUnit?.instructions === undefined ? undefined : deliverAuthorOf(authorUnit.instructions);
    if (deliverAuthor !== undefined) view.session.deliverAuthor = deliverAuthor;
    else delete view.session.deliverAuthor;
    // wicked-core#850 EX-04: a post-hoc delivery reads unverified, with its trees. ABSENT otherwise.
    const deliveryAssurance = deliveryIndex.assuranceFor(view.session.id);
    if (deliveryAssurance !== undefined) view.session.delivery_assurance = deliveryAssurance;
    // crew#762: was delivery asked for? The launch's decision (`deliver: 'pr'`), a post-hoc attempt
    // or a delivery on record says yes; a launch that said `deliver: 'none'` with neither says no.
    // ABSENT when the daemon holds no launch record and no attempt (never fabricated).
    const launchDeliver = runTimingIndex.launchDeliverFor(view.session.id);
    if (launchDeliver === 'pr' || deliveryIndex.wasRequested(view.session.id) || deliveryIndex.isDelivered(view.session.id)) {
      view.session.deliver_requested = true;
    } else if (launchDeliver === 'none') {
      view.session.deliver_requested = false;
    }
    // crew#755: a completed repo-less free-text run answered in text and changed nothing — say so.
    const outcome = freeTextOutcome(view);
    if (outcome !== undefined) view.session.outcome = outcome;
    if (state.deliverUrl !== undefined) view.session.deliverUrl = state.deliverUrl;
    if (state.deliverBranch !== undefined) view.session.deliverBranch = state.deliverBranch;
    if (state.deliverRemote !== undefined) view.session.deliverRemote = state.deliverRemote;
    // crew#720: the final-codebase zip (every outcome), and a deliver phase that refused for want of
    // the provider credential — read from the deliver unit's own refusal line.
    const archive = runtime.codebaseArchives?.get(view.session.id);
    if (archive !== undefined) view.session.codebase_archive = archive;
    const deliverUnit = deliverUnitOf(view);
    // (crew#2011) A declared GitHub host's refusal names its host, and the reading says what to set for THAT host.
    const credMissing = deliverUnit !== null && deliverUnit.status !== 'done' ? missingCredentialsIn(deliverUnit.denial_reason ?? '') : null;
    if (credMissing !== null) view.session.deliver_credentials = credMissing;
    // crew#641/#642 (item 5): chat promotion provenance — ABSENT when not a chat-promoted run.
    const chatSeatCount = runTimingIndex.chatSeatCountFor(view.session.id);
    if (chatSeatCount !== undefined) view.session.chat_seat_count = chatSeatCount;
    const chatGrounded = runTimingIndex.chatGroundedFor(view.session.id);
    if (chatGrounded !== undefined) view.session.chat_grounded = chatGrounded;
    // C1: the chat the run was launched from, on every run (terminal ones too) — ABSENT otherwise.
    const chatId = runTimingIndex.chatIdFor(view.session.id);
    if (chatId !== undefined) view.session.chat_id = chatId;
    // DES-CHAT-ARTIFACTS-001 (A3): the proposal a run answers, the artifact it makes, and a landing that failed.
    const proposalOf = runTimingIndex.proposalOf(view.session.id);
    if (proposalOf !== undefined) {
      view.session.proposal_id = proposalOf.proposalId;
      view.session.artifact_ref = proposalOf.artifactRef;
    }
    const landingFailed = runTimingIndex.landingFailedOf(view.session.id);
    if (landingFailed !== undefined) view.session.landing_failed = landingFailed;
    // DES-CATALOG-002 §4.4: the shape it was launched as and the chat proposal whose Go launched it — ABSENT otherwise.
    const launchedShape = runTimingIndex.shapeOf(view.session.id);
    if (launchedShape !== undefined) view.session.shape = launchedShape;
    const fromProposal = runTimingIndex.fromProposalOf(view.session.id);
    if (fromProposal !== undefined) view.session.from_proposal = fromProposal;
    // crew#552: the onboarding run a chained capture was launched from — ABSENT otherwise.
    const chainedFrom = runTimingIndex.chainedFromOf(view.session.id);
    if (chainedFrom !== undefined) view.session.chained_from = chainedFrom;
    // crew#854: an ask's run, and whether it waits at its TURN gate (answered by the next message,
    // never a gate for the Needs-you count).
    if (runTimingIndex.isAskPath(view.session.id)) {
      view.session.ask_path = true;
      if (isAskTurn(view)) view.session.ask_turn = true;
    }
    // crew#1058: the seats a reassign of each unit is refused for (the work's authors under a
    // distinct-evaluator contract) — the same rule the reassign route applies. ABSENT when none.
    for (const unit of view.units) {
      const refused = reassignRefusedSeats(view, unit.ord);
      if (refused.length > 0) unit.reassign_refused = refused;
    }
    return view;
  };
  // Resolved ONCE and shared by the project routes (which read/write `interactiveRoot`) and the
  // interactive proxy (which resolves a root from it) — two stores would let a PATCH land in one
  // and the proxy keep reading the other.
  const projectSettings = projects.settings ?? new ProjectSettingsStore();
  // `req.actor` is pinned by the auth hooks `createServer` installs; a caller
  // driving this function directly (tests) has no hooks, so downstream code
  // still gets the ONE actor shape via this accessor.
  const actorOf = (req: { actor?: import('../core/types.js').Actor }) => req.actor ?? LOCAL_ACTOR;
  // Owner-only plain-chat runs (api/chat-run-privacy.ts): the run a plain chat launches is visible to the chat's opener only.
  const chatRunPrivacy: ChatRunPrivacyDeps = { authMode: () => security.authMode, runTimingIndex, chatHistory: () => chatHistory };
  /** True when the run is a plain chat's run the requesting actor may not see. `auth: off` is never hidden. */
  const runHiddenFrom = (req: { actor?: import('../core/types.js').Actor }, runId: string): boolean =>
    plainChatRunHidden(chatRunPrivacy, runId, actorOf(req).id);
  /** The same for the opener of a chat, where only the chat is known (a document's sources). A chat with no entry has no
   *  opener, so a private run is hidden from it. */
  const runHiddenFromChat = (runId: string, chatId: string | undefined): boolean =>
    plainChatRunHidden(chatRunPrivacy, runId, chatId === undefined ? undefined : chatHistory?.stateOf(chatId)?.actorId);
  // Every read under `/runs/:id...` answers a hidden run exactly as an unknown one. One hook for the whole family
  // (the run page, events, evidence, units, files, gate, demo...), so a new run read is covered by its path.
  app.addHook('preHandler', async (req, reply) => {
    // Every method: a hidden run is not cancelled, steered or gated by a reader who cannot see it (and the answer does not
    // confirm it exists). Role checks ran first (the auth hook): an observer's write is still the same 403.
    // Decided from the MATCHED route, never the raw URL: the router decodes the path (`/api/v1/%72uns/<id>`) and takes a
    // full-URL request target, so the text of the request need not start with the route's own prefix.
    const route = req.routeOptions.url;
    if (route !== `${V}/runs/:id` && route?.startsWith(`${V}/runs/:id/`) !== true) return;
    if (runHiddenFrom(req, (req.params as { id: string }).id)) return reply.code(404).send({ error: 'Run not found' });
  });
  function clientDetail(req: FastifyRequest): { client?: { userAgent: string } } {
    const userAgent = req.headers['user-agent'];
    return typeof userAgent === 'string' ? { client: { userAgent: userAgent.slice(0, 200) } } : {};
  }
  // crew#753: the blocking `skills.garden` finding (an installed garden older than the minimum), or
  // `null`. Read from the skills runtime's cached health; no seam ⇒ nothing to judge.
  const gardenBlocker = (): { kind: string; severity: string; message: string } | null => {
    const f = runtime.skills?.health().findings.find((x) => x.kind === 'skills.garden' && x.severity === 'error');
    return f === undefined ? null : { kind: f.kind, severity: f.severity, message: f.message };
  };
  /**
   * crew#1145: a launch or onboard admitted while the daemon's background skills ladder runs would be
   * judged against the `publishing` placeholder (no garden finding, no base skill yet) — so the
   * admission waits for the ladder first. Settled at once on an inline boot or without the seam.
   */
  const skillsLanded = async (): Promise<void> => {
    const skills = runtime.skills as Partial<SkillsRuntime> | undefined;
    if (typeof skills?.bootSettled === 'function') await skills.bootSettled();
  };
  /** The typed 422 a launch or onboard answers while {@link gardenBlocker} holds. */
  const gardenRefusalBody = (): import('wicked-crew-api-types').GardenRequiredBody | null => {
    const f = gardenBlocker();
    return f === null ? null : { code: 'garden_required', error: f.message, required: REQUIRED_GARDEN_VERSION };
  };
  // Liveness — also proves the actor + event pump are up.
  //
  // crew#471: the engine's ping is a round trip through its single-writer actor, and a launch that
  // plans many units holds that actor for minutes. Awaiting it made `/health` go dark exactly when
  // an operator needed to know the daemon was up, and each waiting probe pinned a libuv worker
  // thread the rest of the read path needs. So at most ONE ping is in flight (later probes join it)
  // and `/health` waits for it at most HEALTH_PING_WAIT_MS: past that it answers `ping: "busy"` —
  // the daemon serves, the engine is occupied.
  let pingInFlight: Promise<string> | null = null;
  const enginePing = (): Promise<string> => {
    pingInFlight ??= adapter.ping().finally(() => {
      pingInFlight = null;
    });
    let timer: NodeJS.Timeout | undefined;
    const busy = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(ENGINE_BUSY_PING), HEALTH_PING_WAIT_MS);
    });
    return Promise.race([pingInFlight, busy]).finally(() => clearTimeout(timer));
  };
  // `config.manifest` on the routes below (TH-11): the declaration channel the endpoint manifest
  // reads — type names bind to `wicked-crew-api-types` exports where one exists, structural
  // spellings where the contract has no name, statusCodes list every code the route answers on
  // purpose. Declared on the highest-traffic run-lifecycle routes first; the manifest records
  // null / [] for the rest ("where declared", never invented). See src/api/endpoint-manifest.ts.
  // The daemon's QE acceptance setting as read now ('required' when the settings cannot be read:
  // fail closed, never off by accident).
  const qeAcceptanceNow = async (): Promise<'required' | 'off'> =>
    qeAcceptanceMode(await Promise.resolve().then(() => adapter.getSettings()).catch(() => null));
  // The `/health.warnings` list, shared with `GET /system`'s daemon row (DES-SYSTEM-VIEW).
  const healthWarningsOf = (
    stateHome: Awaited<ReturnType<NonNullable<typeof runtime.stateHome>['refresh']>> | null,
    baseSkill: ReturnType<NonNullable<typeof runtime.skills>['baseSkill']> | null,
  ) => [
      ...(stateHome === null ? [] : stateHome.findings.map((f) => ({ kind: f.kind, severity: f.severity, message: f.message }))),
      ...(baseSkill?.finding ? [{ kind: baseSkill.finding.kind, severity: baseSkill.finding.severity, message: baseSkill.finding.message }] : []),
      // crew#1149: while the boot ladder publishes, one info line instead of a base-skill error.
      ...[runtime.skills?.publishingFinding() ?? null].filter((f) => f !== null).map((f) => ({ kind: f.kind, severity: f.severity, message: f.message })),
      // crew#753: a garden older than the minimum is a blocking finding on the first screen too.
      ...[gardenBlocker()].filter((f): f is NonNullable<typeof f> => f !== null),
      // DES-TEAMING-002 T0: the daemon's bus did not open at boot, so the engine was handed none
      // and runs un-teamed. A daemon-level notice (status stays ok: it serves); the per-run
      // `transport:"none"` record lands with P1.
      ...(adapter.busUnavailable != null ? [busUnavailableWarning(adapter.busUnavailable)] : []),
      // wicked-core#631: the engine has the bus but not the calls crew reaches it through.
      ...(adapter.busSeamsOff != null ? [busSeamsOffWarning(adapter.busSeamsOff)] : []),
      // crew#742: a seat that runs ungoverned, or floor seats on a host that cannot arm their
      // boundary, are named before any run starts.
      ...(() => {
        const gov = seatGovernanceSnapshot();
        return [...seatGovernanceWarnings(gov.diagnostics, hostSandboxLauncher(), gov.workEligible), ...gov.imageFindings];
      })(),
      // crew 0.15.2 (#916): a custom seat written council-off with no work flag is now work-eligible
      // by the engine default; each is named once, so the operator can keep it off work.
      ...seatWorkDefaultNow(),
      // crew#1068: the engine has no wicked-vault CLI to record held boundary findings with.
      ...[adapter.vaultBin != null ? vaultBinWarning(adapter.vaultBin) : null].filter((w) => w !== null),
    ];
  // crew#1157: the engine's built-in presets are compiled in, so the chat workflows it carries are
  // read once and held until restart. crew#1767: the read is an actor round trip, so it starts here,
  // at registration (the first probe usually finds it held), at most one is in flight, and `/health`
  // waits for it only inside the ping's own bound: a probe while the actor is busy answers `[]` (the
  // engine's answer is not known yet) and a later probe answers the held list. A failed read is
  // dropped, so the next probe reads again.
  let chatWorkflowsHeld: string[] | null = null;
  let chatWorkflowsRead: Promise<string[]> | null = null;
  const chatWorkflowsLoad = (): Promise<string[]> => {
    if (chatWorkflowsHeld !== null) return Promise.resolve(chatWorkflowsHeld);
    if (typeof adapter.listPresets !== 'function') return Promise.resolve([]);
    chatWorkflowsRead ??= Promise.resolve()
      .then(() => adapter.listPresets())
      .then((presets) => (chatWorkflowsHeld = servedChatWorkflows(presets)))
      .catch(() => [] as string[])
      .finally(() => {
        chatWorkflowsRead = null;
      });
    return chatWorkflowsRead;
  };
  void chatWorkflowsLoad();
  const terminals = security.terminals ?? new TerminalAccess();
  app.get(`${V}/health`, { config: { manifest: { statusCodes: [200] } } }, async (req) => {
    const deadline = performance.now() + HEALTH_PING_WAIT_MS;
    const workflowsRead = chatWorkflowsLoad();
    const ping = await enginePing();
    let chatWorkflowsTimer: NodeJS.Timeout | undefined;
    const chatWorkflows = await Promise.race([
      workflowsRead,
      new Promise<string[]>((resolve) => {
        chatWorkflowsTimer = setTimeout(() => resolve([]), Math.max(0, deadline - performance.now()));
      }),
    ]).finally(() => clearTimeout(chatWorkflowsTimer));
    // F-E2E-030: what this deployment can keep. A composer reads `capabilities.deliverGate`
    // before it promises "pauses at the deliver gate"; a stub-driven route set without the
    // probe honestly reports no gate.
    const capabilities = {
      ...(typeof adapter.engineCapabilities === 'function'
        ? adapter.engineCapabilities()
        : { deliverGate: false, revisesPr: false, chatIdOnLaunch: false, seatChipOnCreate: false }),
      // C1: `AgentSession.chat_id` is served from the daemon's own launch index, whatever the engine.
      runChatId: true,
      // crew#825: `LaunchRunBody.excludeLinkedIssues` + `POST /linked-issues/preview` are served.
      linkedIssuesExclude: true,
      // DES-PM-001 PM-1: PM sources, tracker links, tracker sets in linked issues, tracker actions.
      trackerLinks: true,
      // ASK-C1 (DES-ASK-TEAM-CHAT-001 §5.1): an ask starts a path — the whole contract is the
      // pinned core-ts floor the adapter reports; an older studio reads ABSENT as "every helper
      // answers", a newer one renders the one PA voice.
      askPath: typeof adapter.engineCapabilities === 'function' ? adapter.engineCapabilities().askPath : false,
      // WT-W1: repo-bound launches mint an evidence root only on an addon that takes the field.
      walkthroughRoots: typeof adapter.evidenceRootsSupported === 'function' ? adapter.evidenceRootsSupported() : false,
      // wicked-core#850: `LaunchRunBody.reducedAssurance` is accepted (the installed addon carries the
      // assurance contract); a one-CLI full-assurance launch answers `assuranceNotice`. A route set
      // that cannot probe the addon reports no capability — never an invented one.
      reducedAssurance: typeof adapter.engineCapabilities === 'function' && addonSupportsReducedAssurance(),
      // (DES-STANDIN-001 §4, K2a) `POST /runs` asks the stand-in question (409 `stand_in_choice`), takes
      // `standIns: true`, the `standInReview` setting and the `use_stand_ins` gate answer: the linked engine carries them.
      standIns: typeof adapter.supportsStandIns === 'function' && adapter.supportsStandIns(),
      // QE-IN-APP-WORKFLOWS: `LaunchRunBody.skipQeAcceptance` / `forceQeAcceptance` reach an addon
      // that carries the QE decision; never an invented capability.
      qeAcceptanceOverride: typeof adapter.engineCapabilities === 'function' && addonSupportsQeOverride(),
      // api-types 0.120.0: the daemon's QE acceptance setting, read per probe ('off' = every launch
      // that requires QE acceptance skips it, labelled with the setting).
      qeAcceptance: await qeAcceptanceNow(),
      // api-types 0.128.0: `LaunchRunBody.primary` (the lead agent) is accepted.
      launchPrimary: true,
      // api-types 0.136.0 (DES-SYSTEM-VIEW): `GET /system`, the Nerve Center snapshot, is served.
      system: true,
      // api-types 0.140.0: attention[] is the one needs-you list; unresolved[] + toReview; POST /runs/:id/resolve.
      attentionRanked: true,
      // api-types 0.137.0 (DES-SYSTEM-CHAT): the chat history (list, reopen, close) and attachments.
      chatList: chatHistory !== null,
      chatAttachments: true,
      // api-types 0.141.0 (crew#1157): the read-only workflows `POST /chats {workflow}` runs on THIS
      // engine (`analyze` on a core-ts that carries it); `[]` = plain chats only.
      chatWorkflows,
      // api-types 0.145.0: the evals, insights and schedules surfaces, read off the route table this
      // daemon serves, so a route set booted without one says false rather than an invented true.
      defaultEvals: app.hasRoute({ method: 'GET', url: `${V}/testing/default-evals/suites` }),
      insights: app.hasRoute({ method: 'GET', url: `${V}/insights` }),
      studioUsage: app.hasDecorator('studioUsageEnabled'),
      schedules: app.hasRoute({ method: 'GET', url: `${V}/schedules` }),
      // api-types 0.148.0 (power mode spike 3): a run's working document and steering from it.
      workingDoc: app.hasRoute({ method: 'GET', url: `${V}/runs/:id/working-doc` }),
      // (api-types 0.149.0) Power mode: the routes are served AND the engine runs it.
      powerMode: powerSupported(),
      // (api-types 0.211.0, crew#1512) `GET /runs/:id/gate` carries `actions`: the engine has the read.
      gateActions: typeof adapter.gateActions === 'function' && (adapter.supportsGateActions?.() ?? true),
      // (api-types 0.188.0, crew#1139) A plan approval carries the operator's note (`GateDecision.amend` at a
      // plan_approval gate, with or without `plan`): the engine lands it on the plan's first creator step.
      planGateNote: typeof adapter.supportsPlanGateNote === 'function' && adapter.supportsPlanGateNote(),
      // (api-types 0.156.0, DES-VOICE) Voice mode's routes are served: local speech to text, the model with
      // consent, and the per-person dashboard. Whether transcription can run now is `GET /voice/status`.
      voice: app.hasRoute({ method: 'POST', url: `${V}/voice/transcribe` }),
      // (api-types 0.168.0, wf-catalog) The categorised workflow catalog with the operator's usage.
      workflowCatalog: app.hasRoute({ method: 'GET', url: `${V}/workflows/catalog` }),
      // DES-CATALOG-002 §4.1: `?v=2` on the same route, and `shape` on every launch route.
      workflowCatalogV2: app.hasRoute({ method: 'GET', url: `${V}/workflows/catalog` }),
      launchShape: true,
      // DES-CATALOG-002 §2.3: `POST /workflows/catalog/detect` (the words layer, then the hidden detect-shape turn).
      detectShape: app.hasRoute({ method: 'POST', url: `${V}/workflows/catalog/detect` }),
      // DES-CATALOG-002 §4.6: person-made and revised job proposals, the revising hold, plan answers bound to planRev.
      chatJobProposals: chatJobProposalsOn,
      chatAnswerContext: chatJobProposalsOn,
      chatJobPower: chatJobProposalsOn,
      // Helpers as gates: asked of the engine itself, never inferred from its version. `false` on one without it.
      chatHelperGates: chatJobProposalsOn && addonSupportsHelperGates(),
      reshapeRun: chatJobProposalsOn,
      // crew#1697: soft retire + restore on the Memory page, forget on the Knowledge page.
      memoryRestore: app.hasRoute({ method: 'POST', url: `${V}/memory/unretire` }),
      knowledgeForget: app.hasRoute({ method: 'POST', url: `${V}/knowledge/forget` }),
      // (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §14) Per operation: A1 serves `context` (the chat sees the open
      // artifact and the runs the person names; `seedFromArtifact`); A2 (0.170.0) `proposals`. The operations are later
      // slices (all on, with `stub`, in the test configuration).
      chatArtifacts: { ...chatArtifactFlags },
      // (api-types 0.172.0, DES-APPS-001 K2a) The app store is served; each later route says when it serves for real.
      ...(runtime.apps !== undefined
        ? {
            apps: {
              // (typed against the contract below: a renamed flag fails the build)
              query: appsExecutor !== undefined,
              actions: appsWritePath !== undefined,
              turns: runtime.apps.turns !== null,
              publish: appsServerArtifact() !== null && appsRuntimeDir() !== null && containerEngineKnown(),
              uploads: app.hasRoute({ method: 'POST', url: `${V}/apps/uploads` }),
              sourceCheck: runtime.apps.sourceStage !== null,
            } satisfies import('../core/types.js').AppsCapabilities,
          }
        : {}),
    };
    // wicked-core#411 / crew#497: the state-home blocker rides the health probe as a WARNING. The
    // daemon still SERVES (status stays ok — studio must load and show the blocker) but refuses to
    // launch while the state home holds an entry the worker Read fence cannot classify. Re-surveyed
    // per probe (two readdirs) so an entry that appears after boot is reported without a restart;
    // the field is ABSENT when there is nothing to say, and on a route set booted without the watch.
    const stateHome = runtime.stateHome !== undefined ? await runtime.stateHome.refresh() : null;
    // crew#554: the BASE skill posture for the next launch — the composer's confirm line
    // ("discipline skill: <name> gen N" / "MISSING — …"). Cached by the skills runtime: no I/O.
    const baseSkill = runtime.skills?.reportedBaseSkill() ?? null;
    // F-W1-102: the base skill's ERROR rides `warnings` too. A daemon under `require` with no published
    // generation holding the skill (the crew-only install: no wicked-garden) REFUSES every launch at
    // intake — it must never read "status ok, no warnings". The SAME finding object as
    // `baseSkill.finding` and `/diagnostics.skills.findings[]` (one surface, no new field;
    // `HealthWarning.kind` is open); status stays ok because the daemon serves and studio must load
    // and show it — exactly the state-home blocker's precedent above.
    const warnings = healthWarningsOf(stateHome, baseSkill);
    return {
      status: 'ok',
      version: PKG_VERSION,
      ping,
      capabilities,
      // Whether THIS person may open a terminal, and why not, so a skin can say so before they try.
      terminal: terminals.mayOpen(actorOf(req)) ? { allowed: true } : { allowed: false, reason: terminals.reason(actorOf(req)) },
      baseSkill,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  });

  // The daemon's self-knowledge surface (diagnostics): what is deployed, what it stores, what
  // has gone wrong recently, and whether ACP is really working across the CLIs — the answer
  // that previously lived only in raw NDJSON under the state home. READ-ONLY throughout, and
  // honest throughout: a field the daemon cannot answer is null/empty, never fabricated.
  // The ACP fold and the binary probes are cached (briefly / per-process) so a polling skin
  // can never turn this GET into an event-log re-reader or a `--version` spawner per request.
  const acpFoldCache = new AcpFoldCache();
  const engineVersionCache = new EngineVersionCache();
  const floorCacheCache = new FloorCacheCache();
  // crew#1126: what wicked holds on the state-home volume, read only when the disk row is low (60 s cache).
  const diskStoresCache = new DiskStoreCache(async (volumePath, deadline) =>
    readDiskStores({ volumePath, deadline, floorCache: () => floorCacheCache.getRaw(), repos: await adapter.listRepos() }),
  );
  // The governance block (crew#495): the store the engine's emit seam writes to (as the adapter
  // exported it — `null` on a boot that resolved none), its record count through the engine
  // binding when the addon has one, and the dead-letter outbox folded on change. Built at boot so
  // the record baseline is the boot baseline.
  const governanceDiagnostics = new GovernanceDiagnostics(
    adapter.governanceStore ?? null,
    CoreAdapter.eventStoreCounter(),
    runtime.governanceLegacyOutboxPath === undefined ? legacyHomeOutboxPath() : runtime.governanceLegacyOutboxPath,
  );
  // The daemon's Kubernetes cluster (k8s runner): one bounded, single-flight read of the engine's
  // `cluster status --json`, shared by `/diagnostics.cluster` and the `/system` cluster + gateway rows.
  const clusterSystemExec: SystemExecLike =
    runtime.systemExec ?? ((file, args, opts) => execCapped(file, args, opts));
  const clusterReader = new ClusterStatusReader(() => {
    const db = typeof adapter.dbPath === 'string' && adapter.dbPath !== '' && adapter.dbPath !== ':memory:' ? adapter.dbPath : null;
    return { exe: (process.env['WICKED_CORE_EXE'] ?? '').trim() || null, home: db !== null ? stateHomeOfDb(db) : null, exec: clusterSystemExec };
  });
  // The diagnostics body, shared by `GET /diagnostics` (the raw dump) and `GET /system` (the
  // Nerve Center snapshot, which carries every block of it on its rows — DES-SYSTEM-VIEW).
  // `/system` reads the cluster itself (its own bound), so only `/diagnostics` waits on it here.
  const diagnosticsNow = async (opts: { cluster?: boolean } = {}) => {
      // `dbPath` is a readonly field of the real adapter; a stub-driven route set may lack it,
      // and diagnostics over an unknown store honestly reports no stores and no ACP record.
      const dbPath = typeof adapter.dbPath === 'string' && adapter.dbPath !== '' ? adapter.dbPath : null;
      const [stores, byCli, engineBinaries, governance, floorCache] = await Promise.all([
        dbPath !== null ? listStoreFiles(dbPath) : Promise.resolve([]),
        dbPath !== null
          ? acpFoldCache.get(eventsDirOf(dbPath))
          : Promise.resolve<Awaited<ReturnType<AcpFoldCache['get']>>>({}),
        engineVersionCache.get(),
        governanceDiagnostics.health(),
        floorCacheCache.get(),
      ]);
      const seatGovernance = seatGovernanceSnapshot();
      const uptimeMs = Math.round(process.uptime() * 1000);
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 7701;
      return {
        components: {
          crew: PKG_VERSION,
          studioBundle:
            runtime.studioRoot !== undefined ? readStudioBundleVersion(runtime.studioRoot) : null,
          coreTs: installedPackageVersion('wicked-core-ts'),
          engineBinaries,
        },
        daemon: { uptimeMs, startedAt: Date.now() - uptimeMs, port },
        stores,
        recentErrors: runtime.errorRing?.list() ?? [],
        acp: { byCli },
        // The skills seam's last outcome (skills keystone): published / fallback / blocked /
        // config-error, with the `skills.*` findings the ladder produced — the operator's one
        // read-only answer to "why do launches refuse the snapshot".
        // crew#661's `phaseSkillGaps` stays on the wire, always `[]` since crew#935: no seam arms
        // without its declared skill (the interactive presets fail such a run instead).
        skills: withPhaseSkillGaps(runtime.skills?.health() ?? disabledSkillsHealth()),
        // Is the governance evidence LANDING (crew#495): the store, the records on it, the dead
        // letters — with a `governance.deadletter` finding the moment the outbox holds one.
        governance,
        // DC-S4b: the chat recorder's per-CLI `wicked-decisions` compliance (null without the chat host).
        decisions: chatRecorder?.diagnostics() ?? null,
        // The state-home classification (wicked-core#411 / crew#497): which state home the worker
        // Read fence classifies, every entry it cannot classify there (top level and skills root),
        // who classified (the engine, or crew's registry copy on an older addon) and whether that
        // refuses launches — re-surveyed per read. `null` on a route set booted without the watch.
        stateHome: runtime.stateHome !== undefined ? await runtime.stateHome.refresh() : null,
        // crew#742: per seat — transport, the record's OS sandbox, the engine's governance class,
        // input governance enforced / claimed / unenforced, the mode per scope kind; plus the
        // registry overlay file and this host's OS launcher.
        seatGovernance: {
          rosterFile: seatRosterFile(),
          hostBoundary: hostSandboxLauncher(),
          seats: seatGovernance.diagnostics,
          // The same `seat.work_default` findings `/health.warnings` carries (api-types 0.133.0).
          roleFindings: seatWorkDefaultNow(),
          imageFindings: seatGovernance.imageFindings,
        },
        // crew#740: which memory store this daemon reads and writes, and the isolation notice.
        memoryStore: memoryStoreInfo(),
        // crew#1068: the wicked-vault CLI handed to the engine, with a remedy when it has none.
        // `null` on a route set driven without the real adapter.
        vault: adapter.vaultBin != null ? vaultDiagnostics(adapter.vaultBin) : null,
        // crew#1147: the repo-checks floor cache's disk usage (cached 60 s); `null` on an addon without it.
        floorCache,
        // crew-0183: the repo watcher's standing and loop numbers; null on a route set without it.
        repoWatch: runtime.repoWatch?.diagnostics() ?? null,
        // Settings C3: why the token file's last reload failed (the previous set is in force); null when fine, absent without a store.
        ...(security.tokens != null ? { authTokens: { reload_error: security.tokens.reloadError() } } : {}),
        // wicked-crew#1481: every project graph refresh since boot — running (with its budget) or idle, and its last failure.
        projectGraphRefresh: projectGraphRefreshDiagnostics(),
        // The daemon's Kubernetes cluster (k8s runner), on the container floor only.
        ...(opts.cluster === true && isContainerSeatFloor() ? { cluster: clusterDiagnostics(await clusterReader.read()) } : {}),
      };
  };
  app.get(
    `${V}/diagnostics`,
    { config: { manifest: { responseType: 'DiagnosticsResponse', statusCodes: [200] } } },
    async () => diagnosticsNow({ cluster: true }),
  );

  // Who am I talking to the daemon as? (task #88). In local mode this is
  // always the implicit full-trust local actor; in required mode it names the
  // token's actor — the cheap probe a skin uses to decide what to render.
  app.get(`${V}/whoami`, async (req) => ({
    actor: actorOf(req),
    authMode: security.authMode,
  }));

  // The actor audit trail (task #88): who launched/steered/governed what.
  // Read-only (observer trust); newest first; `?runId=` / `?action=` / `?limit=` / `?since=`.
  // `since` (unix millis, inclusive) is the lower time bound a skin's "while you were away"
  // handover reads — the trail since the operator's last visit (studio wave 2b).
  app.get(
    `${V}/audit`,
    { config: { manifest: { responseType: 'AuditPage', statusCodes: [200, 400, 500] } } },
    async (req, reply) => {
      const q = req.query as {
        runId?: string | string[];
        action?: string | string[];
        limit?: string | string[];
        since?: string | string[];
      };
      const first = (v: string | string[] | undefined): string | undefined =>
        (Array.isArray(v) ? v[0] : v)?.trim() || undefined;
      const runId = first(q.runId);
      const action = first(q.action);
      const limitRaw = first(q.limit);
      // Reject partial-numeric strings like "10abc" — parseInt accepts those,
      // Number() is strict and returns NaN for them (Copilot, #250).
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
      if (limitRaw !== undefined && (!Number.isFinite(limit) || (limit as number) < 1 || !Number.isInteger(limit))) {
        return reply.code(400).send({ error: '`limit` must be a positive integer' });
      }
      // Same strict parse as `limit`, but zero is a valid clock (the epoch).
      const sinceRaw = first(q.since);
      const since = sinceRaw !== undefined ? Number(sinceRaw) : undefined;
      if (sinceRaw !== undefined && (!Number.isInteger(since) || (since as number) < 0)) {
        return reply.code(400).send({ error: '`since` must be a non-negative integer (unix millis)' });
      }
      try {
        const entries = await audit.read({
          ...(runId !== undefined ? { runId } : {}),
          ...(action !== undefined ? { action } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(since !== undefined ? { since } : {}),
        });
        // (crew#1317) A non-human reader gets the MCP and source lines without their connection data.
        // Owner-only chat runs: no entry about a hidden run, nor about a chat the reader does not own (ids, askPath launch
        // lines, gate decisions of the run). The cap above counts before this filter, so a page may be shorter.
        const shown = entries.filter((e) => {
          const rec = e as unknown as { runId?: unknown; detail?: Record<string, unknown> | null };
          if (typeof rec.runId === 'string' && runHiddenFrom(req, rec.runId)) return false;
          for (const k of ['chatId', 'chat', 'chat_id', 'conversationId']) {
            const c = rec.detail?.[k];
            if (typeof c === 'string' && security.authMode === 'required' && !chatHistory?.ownedAt(c, actorOf(req).id, e.ts)) return false;
          }
          // Any other run named in the detail (retryOf, chainedFrom...) that is a hidden run.
          for (const v of Object.values(rec.detail ?? {})) if (typeof v === 'string' && runHiddenFrom(req, v)) return false;
          return true;
        });
        return { entries: auditFor(actorOf(req), shown) };
      } catch (err) {
        return reply.code(500).send({ error: message(err) });
      }
    },
  );

  // Report the actually-bound port/host (honours --port / CREW_PORT / port 0).
  app.get(`${V}/config`, async () => {
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 7701;
    const host = typeof addr === 'object' && addr ? addr.address : '127.0.0.1';
    return { port, host };
  });

  // The council seats for the launch form (static production roster), each carrying its RUNTIME
  // health (crew#274) and its STANDING (F-2R2-009) — `api/roster-standing.ts` is the ONE accessor
  // every launch path shares (F-RECON-002/003: the interactive seams, the adapter's onboarding
  // launch and `wicked-crew start` used to hand the engine the RAW registry roster, so signed-out
  // seats were convened and even elected). `createServer` injects the daemon's single instance
  // (built over the same `seatHealth`); a directly-driven route set builds an equivalent one here.
  // `POST /chats` seats its defaults through the SAME standing, so the roster and the chat never
  // disagree about a seat.
  const seatLoginDeps: SeatLoginDeps = seatLoginDepsFor(adapter.dbPath, runtime.seatLoginExec);
  const containerStatus = runtime.rosterWithStanding?.containerStatus ?? new SeatContainerStatus(seatLoginDeps);
  const rosterWithStanding: RosterWithStanding =
    runtime.rosterWithStanding ?? rosterWithStandingFactory({ seatHealth, signedIn, containerStatus });
  if (runtime.managedSeats !== undefined) registerManagedSeatRoutes(app, `${V}/seat-defaults`, runtime.managedSeats, rosterWithStanding, actorOf);
  // A3b (DES-seats-page): `?refresh=<key>` re-runs that seat's sign-in check now and waits for it,
  // bounded, so the Agents page's "I've signed in: check again" reads the seat's fresh answer, not
  // the probe cache's 30-second-old one. A read with no parameter never waits.
  app.get(
    `${V}/roster`,
    { config: { manifest: { responseType: 'RosterResponse', statusCodes: [200, 400] } } },
    async (req, reply) => {
      const raw = (req.query as { refresh?: string | string[] }).refresh;
      if (raw === undefined) return { roster: markOptIn(rosterWithStanding()) };
      const key = Array.isArray(raw) ? undefined : raw.trim();
      if (key === undefined || key === '' || !rosterWithStanding().some((s) => s.key === key)) {
        return reply.code(400).send({ error: `Invalid ?refresh — expected one roster seat key, got ${JSON.stringify(raw)}` });
      }
      const outcome = rosterWithStanding.recheck !== undefined ? await rosterWithStanding.recheck(key, ROSTER_REFRESH_WAIT_MS) : 'not_probed';
      return { roster: markOptIn(rosterWithStanding()), refresh: { key, outcome } };
    },
  );
  /** crew#742: the seats' governance standing, read from the standing roster (empty when the
   *  roster cannot be read — the roster route reports that failure itself). */
  const seatGovernanceSnapshot = (): { diagnostics: SeatGovernanceDiagnostic[]; workEligible: ReadonlySet<string>; imageFindings: Array<{ kind: string; severity: 'warning'; message: string }> } => {
    try {
      // One roster read feeds both: the warnings follow the work role flag (not the council flag, and
      // not the runtime-gated `work_eligible`), which the published diagnostics do not carry.
      const roster = rosterWithStanding();
      return {
        diagnostics: seatGovernanceDiagnostics(roster as unknown as DiagnosticSeatInput[]),
        imageFindings: roster.filter((seat) => seat.seat_image_unavailable !== undefined).map((seat) => ({
          kind: 'seat.image_unavailable', severity: 'warning', message: `${seat.display_name ?? seat.key}: ${seat.seat_image_unavailable}`,
        })),
        workEligible: new Set(roster.filter((seat) => seat.seat_eligible_for_work !== false).map((seat) => String(seat.key))),
      };
    } catch {
      return { diagnostics: [], workEligible: new Set(), imageFindings: [] };
    }
  };

  /**
   * The seat record per query (`<days> <project>`), F35: one read at a time per query, which every
   * caller asking meanwhile shares, kept while the views snapshot it was read from is current (held
   * weakly: a kept answer never keeps an old snapshot alive). At most {@link SEAT_RECORDS_KEPT}
   * answered queries are kept (trimmed as each read settles); a read in flight is never dropped, so it
   * stays shared.
   */
  const seatRecords = new Map<string, { of: WeakRef<RunViewsSnapshot>; read: Promise<SeatRecordResponse | null>; settled: boolean }>();
  const SEAT_RECORDS_KEPT = 16;
  /** Drop the oldest answered queries past {@link SEAT_RECORDS_KEPT}; a read in flight is never dropped. */
  const trimSeatRecords = (): void => {
    let answered = 0;
    for (const kept of seatRecords.values()) if (kept.settled) answered++;
    for (const [k, kept] of seatRecords) {
      if (answered <= SEAT_RECORDS_KEPT) break;
      if (kept.settled) {
        seatRecords.delete(k);
        answered--;
      }
    }
  };
  const readSeatRecord = async (snapshot: RunViewsSnapshot, days: number, project: string | undefined): Promise<SeatRecordResponse | null> => {
    const detail = structuredClone(snapshot.views) as SessionView[];
    await backfillEndedAt(detail);
    const all = detail.map(decorateRun);
    // Private chat runs are no part of the team's seat record (counts and cost would reveal their existence and size).
    const open = all.filter((v) => !plainChatRunHidden(chatRunPrivacy, v.session.id, undefined));
    const views = project === undefined ? open : open.filter((v) => v.session.project_id === project);
    return seatRecord(
      views,
      async (id) => {
        // crew#2024: a run whose log cannot be read stops the fold, naming it (503); the shared read is dropped.
        const engine = await readRunHistory(id, (rid) => adapter.runEvents(rid));
        if (engine === null) return null;
        const daemon = runtime.stallFrames?.(id) ?? [];
        return daemon.length === 0 ? engine : [...engine, ...(daemon as unknown as RecordedEvent[])];
      },
      { days, now: Date.now() },
    );
  };

  // Each seat's week (studio's weekly 1:1 per agent; api-types 0.52.0): units, first pass, rework,
  // stalls, bench and cost, folded from the runs' durable event logs by `seatRecord` — nothing new
  // is stored. The daemon's remembered stall frames join the engine's, as on `/runs/:id/events`.
  app.get(
    `${V}/roster/record`,
    { config: { manifest: { responseType: 'SeatRecordResponse', statusCodes: [200, 400, 503] } } },
    async (req, reply) => {
      const raw = (req.query as { days?: string | string[] }).days;
      let days = SEAT_RECORD_DEFAULT_DAYS;
      if (raw !== undefined) {
        const one = Array.isArray(raw) ? undefined : raw;
        const n = one !== undefined && /^[1-9][0-9]?$/.test(one) ? Number(one) : NaN;
        if (!(n >= 1 && n <= SEAT_RECORD_MAX_DAYS)) {
          return reply.code(400).send({ error: `Invalid ?days — expected one whole number from 1 to ${SEAT_RECORD_MAX_DAYS}, got ${JSON.stringify(raw)}` });
        }
        days = n;
      }
      // api-types 0.113.0: `?project=<id>` folds only that project's runs (the dashboards' spend);
      // the answer echoes it, so a skin can tell a scoped answer from an older daemon's global one.
      const rawProject = (req.query as { project?: string | string[] }).project;
      if (rawProject !== undefined && (Array.isArray(rawProject) || rawProject.trim() === '')) {
        return reply.code(400).send({ error: 'Invalid ?project — expected one project id' });
      }
      const project = rawProject?.trim();
      // F35: it reads up to SEAT_RECORD_RUN_CAP run logs and studio asks from every tab, so one read
      // per query runs at a time, shared, and is kept while its views snapshot is current.
      const snapshot = await adapter.runViewsSnapshot();
      const key = `${days} ${project ?? ''}`;
      let entry = seatRecords.get(key);
      if (entry === undefined || (entry.settled && entry.of.deref() !== snapshot)) {
        const started = { of: new WeakRef(snapshot), read: readSeatRecord(snapshot, days, project), settled: false };
        seatRecords.delete(key);
        seatRecords.set(key, started);
        started.read.then(
          () => {
            started.settled = true;
            trimSeatRecords();
          },
          () => {
            if (seatRecords.get(key) === started) seatRecords.delete(key);
          },
        );
        entry = started;
      }
      let out: SeatRecordResponse | null;
      try {
        out = await entry.read;
      } catch (err) {
        if (err instanceof RunHistoryUnreadable) return reply.code(503).send({ code: err.code, error: `Seat records are unavailable now: ${err.message}` });
        throw err;
      }
      if (out === null) {
        return reply.code(503).send({ error: 'Seat records are unavailable: this wicked-core build has no event-log read binding' });
      }
      return project === undefined ? out : { ...out, project };
    },
  );

  // Open a file/folder with the OS default application (crew#273) — the studio Files tab's
  // click-to-open. The open MUST happen daemon-side (the SPA cannot spawn a process), which is
  // why the path is validated first: absolute, and inside one of the caller-visible roots — the
  // run's workdir + extra write roots (when `runId` is given) or a registered repo root. The
  // run's QE evidence/decisions dirs (`.wicked-qe`/`.wicked-testing`) live under the repo root,
  // so the repo-root rule covers them. Never an arbitrary path.
  app.post(`${V}/open`, async (req, reply) => {
    const parsed = OpenPathSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid open request'));
    }
    const { path: rawPath, runId } = parsed.data;
    if (!isAbsolute(rawPath)) {
      return reply.code(400).send({ error: '`path` must be an absolute path' });
    }
    const target = resolve(rawPath);
    let roots: string[];
    try {
      let session: SessionView['session'] | undefined;
      if (runId !== undefined) {
        const view = await adapter.runView(runId);
        if (view === undefined) {
          return reply.code(404).send({ error: `unknown run: ${runId}` });
        }
        session = view.session;
      }
      roots = allowedRootsFor(session, await adapter.listRepos());
    } catch (err) {
      return reply.code(500).send({ error: message(err) });
    }
    if (!roots.some((root) => isInsideRoot(root, target))) {
      return reply.code(403).send({
        error:
          "path is outside every allowed root (the run's workdir/write roots and the registered repos)",
      });
    }
    try {
      await openWithOs(target);
    } catch (err) {
      return reply.code(502).send({ error: `could not open ${target}: ${message(err)}` });
    }
    return { status: 'opened' };
  });

  // ── Run file & diff reads (DES-FEEDBACK-002 CREW-1) ────────────────────────
  // The studio's in-app viewer (P0-3). Both routes are GET-only assembly of reviewed machinery:
  // the SAME containment `POST /open` runs (`allowedRootsFor` + fail-closed `isInsideRoot`) over
  // the SAME root set (run workdir + extra write roots + registered repo roots), capped payloads,
  // and `execCapped` git with argv arrays. Threat delta over /open is strictly smaller: these only
  // return bytes the daemon can already read inside the same containment — no OS opener, no write.

  /** Resolve `:id` → the run's session, and the contained target from `?path=` when present.
   *  Shared by both routes so their validation ladders (404 unknown run → 400 non-absolute →
   *  403 outside every root) cannot drift. Returns `null` after replying. */
  const resolveRunPath = async (
    reply: FastifyReply,
    id: string,
    rawPath: string | undefined,
  ): Promise<{ session: SessionView['session']; target?: string } | null> => {
    let session: SessionView['session'];
    let roots: string[];
    try {
      const view = await adapter.runView(id);
      if (view === undefined) {
        await reply.code(404).send({ error: `unknown run: ${id}` });
        return null;
      }
      session = view.session;
      if (rawPath === undefined) return { session };
      roots = allowedRootsFor(session, await adapter.listRepos());
    } catch (err) {
      await reply.code(500).send({ error: message(err) });
      return null;
    }
    if (!isAbsolute(rawPath)) {
      await reply.code(400).send({ error: '`path` must be an absolute path' });
      return null;
    }
    const target = resolve(rawPath);
    if (!roots.some((root) => isInsideRoot(root, target))) {
      await reply.code(403).send({
        error:
          "path is outside every allowed root (the run's workdir/write roots and the registered repos)",
      });
      return null;
    }
    return { session, target };
  };

  /**
   * (crew#1324, DES-KNOWLEDGE-DATA-001 §5.2) An app repo's files are a person's to read: its `apps.lock.json`
   * pins each source's connection descriptor, `queries/` holds SQL that names relations, `apps.json` holds what
   * its actions write. A non-human actor ({@link viewOf} `agent`) is refused both reads when the run works in an
   * app's repository, or the path or the run's worktree is inside one (so every file of an app's run, and the run
   * branch's diff); `GET /apps/:app` answers it the agent-safe view. With no app store (an unreadable one leaves
   * Apps off) crew cannot tell an app's files from any other, so a non-human reads no run file or diff. Humans
   * (studio's run pages) are unchanged. Returns `true` after replying.
   */
  const appFilesRefused = async (
    req: FastifyRequest,
    reply: FastifyReply,
    session: SessionView['session'],
    target: string | undefined,
  ): Promise<boolean> => {
    if (viewOf(actorOf(req)) === 'full') return false;
    const repos = runtime.apps?.appRepos();
    const appRun = (): boolean => {
      if (repos === undefined) return true;
      if (session.repo_ref !== null && repos.some((r) => r.repoId !== '' && r.repoId === session.repo_ref)) return true;
      const paths = [target, session.workdir].filter((p): p is string => typeof p === 'string' && p.length > 0);
      return paths.some((p) => repos.some((r) => mayBeInsideRoot(r.root, p)));
    };
    if (!appRun()) return false;
    await reply.code(403).send({
      code: 'app_files_human_only',
      error: "an app's files are read by people; GET /apps/:app answers the agent-safe view of the app",
    });
    return true;
  };

  /** A git read for the viewer routes (the worktree diff, the run branch's diff and file) that failed: one mapping. */
  const gitReadError = (reply: FastifyReply, err: unknown, what: 'diff' | 'file' = 'diff') => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return reply.code(500).send({ error: 'git executable not found on server' });
    }
    // execCapped throws (no partial output attached) past its 64 MiB daemon-wide buffer —
    // beyond graceful truncation, so the answer is an explicit, actionable refusal
    // rather than a generic 500 (Copilot, #305).
    if (err instanceof ExecOutputTooLarge) {
      return reply.code(507).send({
        error: what === 'diff'
          ? "diff output exceeds the server's execution buffer — narrow the request with ?path="
          : "the file's git read exceeds the server's execution buffer",
      });
    }
    // crew#790: git stopped before it answered (the daemon's 10 s timeout on a busy host) is not a
    // server fault to report as a bare 500 — say it is busy and when to ask again.
    if (isGitStopped(err)) {
      return reply
        .code(503)
        .header('retry-after', '5')
        .send({ error: 'git did not answer in time — the host is busy; try again shortly', code: 'diff_busy' });
    }
    return reply.code(500).send({ error: message(err) });
  };

  /** A run's worktree is there to read: the directory exists and, for a run bound to a registered repository, its
   *  `.git` link too (crew#1057: the delivered-worktree sweep deletes the link before the directory). */
  const worktreeIntact = (session: SessionView['session']): boolean => {
    const workdir = session.workdir;
    if (typeof workdir !== 'string' || workdir.length === 0 || !existsSync(workdir)) return false;
    return session.repo_ref === null || existsSync(join(workdir, '.git'));
  };

  /**
   * (wave 6, F-7R2-013; crew#2006) Where a run's work lives once its worktree is gone: the registered repository root,
   * the run branch (the engine-recorded `run_branch`, else `wicked/<id>`), its recorded `base_commit`, and a contained
   * path made relative to the branch's tree: under the (gone) worktree first (engine worktrees live UNDER the repo
   * root, `wicked-worktrees/<id>`, and a path inside one is worktree-relative on the branch, codex r1), else under the
   * repo root. `{ outside }` when the path is in neither; `null` when the run has no registered repository.
   */
  const runBranchOf = async (
    session: SessionView['session'],
    id: string,
    target: string | undefined,
  ): Promise<{ root: string; branch: string; base: string | null; rel: string | undefined } | { outside: string } | null> => {
    const root = session.repo_ref !== null ? await repoRootOf(session.repo_ref) : undefined;
    if (root === undefined) return null;
    const recorded = session as typeof session & { run_branch?: string; base_commit?: string };
    const branch = typeof recorded.run_branch === 'string' && recorded.run_branch !== '' ? recorded.run_branch : `wicked/${id}`;
    const base = typeof recorded.base_commit === 'string' && recorded.base_commit !== '' ? recorded.base_commit : null;
    if (target === undefined) return { root, branch, base, rel: undefined };
    // The path below the root as spelled: an alias spelling of the root maps to the same path (codex r1 on crew#2006),
    // and a symlink in the checkout names itself, never its target (R-B on crew#2006).
    const workdir = session.workdir;
    const inWorktree = typeof workdir === 'string' && workdir.length > 0 ? relativeUnder(workdir, target) : null;
    if (inWorktree !== null) return { root, branch, base, rel: inWorktree };
    const inRepo = relativeUnder(root, target);
    if (inRepo !== null) return { root, branch, base, rel: inRepo };
    return { outside: root };
  };

  // Fastify parses a repeated param as string[] (Copilot, #250/#266). These are FILE-READ
  // routes: `?path=a&path=b` is rejected outright (400) rather than silently reading as
  // either (Copilot, #305).
  const REPEATED_PATH = Symbol('repeated path param');
  const singlePathQ = (
    v: string | string[] | undefined,
  ): string | undefined | typeof REPEATED_PATH =>
    Array.isArray(v) ? REPEATED_PATH : v?.trim() || undefined;

  // File content from the run's contained roots: 512 KB cap (`truncated: true` past it, first
  // 512 KB served), NUL-in-first-8KB binary sniff (`binary: true`, `content: ""`). Read-only by
  // construction (`fs` read, or read-only git on the run branch once the worktree is reaped,
  // crew#2006); no directory listing — the studio already has the file list.
  app.get(`${V}/runs/:id/files`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const rawPath = singlePathQ((req.query as { path?: string | string[] }).path);
    if (rawPath === REPEATED_PATH) {
      return reply.code(400).send({ error: '`path` may be given at most once' });
    }
    if (rawPath === undefined) {
      return reply.code(400).send({ error: '`path` query parameter is required' });
    }
    const resolved = await resolveRunPath(reply, id, rawPath);
    if (resolved === null) return reply;
    if (await appFilesRefused(req, reply, resolved.session, resolved.target)) return reply;
    const target = resolved.target as string;
    // (crew#2006) A finished run's worktree is reaped (or being swept): its work is the run branch, which its diff reads
    // too. Chosen BEFORE any disk read, as the diff chooses it, so neither the registered checkout nor a half-swept
    // worktree answers for the run (codex r1). A run with no branch keeps today's disk read.
    const NO_BRANCH = Symbol('no run branch');
    const fromBranch = async () => {
      const at = await runBranchOf(resolved.session, id, target);
      if (at === null || 'outside' in at || at.rel === undefined) return NO_BRANCH;
      try {
        const read = await branchFileCapped(at.root, at.branch, at.rel);
        if (read === null) return NO_BRANCH;
        if (read === 'no-entry') return reply.code(404).send({ error: `no such file: ${target}` });
        return { path: target, ...read };
      } catch (branchErr) {
        if (branchErr instanceof NotARegularFileError) {
          return reply.code(400).send({ error: `\`path\` is not a regular file in the run branch: ${target}` });
        }
        return gitReadError(reply, branchErr, 'file');
      }
    };
    if (!worktreeIntact(resolved.session)) {
      const answer = await fromBranch();
      if (answer !== NO_BRANCH) return answer;
    }
    try {
      const read = await readFileCapped(target);
      return { path: target, ...read };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // The worktree went while this request read it.
        if (!worktreeIntact(resolved.session)) {
          const answer = await fromBranch();
          if (answer !== NO_BRANCH) return answer;
        }
        return reply.code(404).send({ error: `no such file: ${target}` });
      }
      if (err instanceof NotARegularFileError) {
        return reply.code(400).send({ error: `\`path\` is not a regular file: ${target}` });
      }
      return reply.code(500).send({ error: message(err) });
    }
  });

  // The run's worktree diff against HEAD — or, with `?base=` (CREW-UX-1, DES-UX-001 §8.1),
  // against the run branch's fork point (`base=merge-base`) or a plain in-repo ref, so committed
  // run work is visible. Staged + unstaged; untracked appended as all-addition `--no-index`
  // hunks; whole-tree or `?path=` narrowed. 1 MB output cap. `diff: ""` is a real answer (clean
  // tree), not an error. 409 — not 404 — when the run has no workdir or the workdir has been
  // reaped: the RUN exists; what is gone is the thing to diff against. `base` is a baseline,
  // NEVER a command surface: anything that is not the merge-base literal or a plain resolvable
  // ref (flags, paths, ranges, separators) is a named 400 before any git process sees it.
  app.get(`${V}/runs/:id/diff`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { path?: string | string[]; base?: string | string[] };
    const rawPath = singlePathQ(q.path);
    if (rawPath === REPEATED_PATH) {
      return reply.code(400).send({ error: '`path` may be given at most once' });
    }
    const rawBase = singlePathQ(q.base);
    if (rawBase === REPEATED_PATH) {
      return reply.code(400).send({ error: '`base` may be given at most once' });
    }
    const resolved = await resolveRunPath(reply, id, rawPath);
    if (resolved === null) return reply;
    if (await appFilesRefused(req, reply, resolved.session, resolved.target)) return reply;
    const workdir = resolved.session.workdir;
    /** The route's one error mapping, shared by the worktree and the branch reads. */
    const diffError = (err: unknown) => {
      // Named 400s (§8.1): malformed base (not a plain ref) and well-formed-but-unresolvable
      // base are both client errors, each with its error name in the body — never a git 500.
      if (err instanceof InvalidDiffBaseError || err instanceof UnresolvableDiffBaseError) {
        return reply.code(400).send({ error: `${err.name}: ${message(err)}` });
      }
      return gitReadError(reply, err);
    };
    /** The run branch's diff, when the worktree is gone (or went while this request ran). */
    const fromBranchOr409 = async () => {
      // Wave 6 (F-7R2-013): the engine reaps a completed run's worktree, and the run page went dark
      // (`409 workdir no longer exists`). The run's WORK is not gone — it lives on the `wicked/<id>`
      // branch of the registered repo, and the wave-6 engine records `run_branch` + `base_commit`
      // on the session. Serve the diff from the BRANCH (`source: 'branch'`): the recorded branch
      // (else `wicked/<id>`) against the recorded base (else its merge-base with the default
      // branch), `?base=<ref>` overriding the base with a plain in-repo ref. Only when there is
      // neither a worktree nor a branch does the 409 stand — and then it says so.
      const at = await runBranchOf(resolved.session, id, resolved.target);
      if (at !== null) {
        let base: string | null = 'base' in at ? at.base : null;
        if (rawBase !== undefined && rawBase !== '' && rawBase !== MERGE_BASE_LITERAL) {
          if (!isPlainRef(rawBase)) {
            return reply.code(400).send({
              error: `InvalidDiffBaseError: \`base\` must be the literal '${MERGE_BASE_LITERAL}' or a plain git ref`,
            });
          }
          base = rawBase;
        }
        // Narrowing: a path under the (gone) worktree or under the repo root, made repo-relative.
        if ('outside' in at) {
          return reply.code(400).send({
            error: `\`path\` must be inside the run's worktree or its repository to diff: ${at.outside}`,
          });
        }
        try {
          const fromBranch = await branchDiff(at.root, at.branch, base, at.rel);
          if (fromBranch !== null) return fromBranch;
        } catch (err) {
          return diffError(err);
        }
      }
      if (typeof workdir !== 'string' || workdir.length === 0) {
        return reply.code(409).send({ error: `run ${id} has no workdir and no run branch — nothing to diff` });
      }
      return reply.code(409).send({
        error: `run ${id}'s workdir no longer exists (${workdir}) and its run branch holds no commits — nothing to diff`,
      });
    };
    // crew#1057: the delivered-worktree sweep (`git worktree remove`) deletes the worktree's files,
    // its `.git` link among them, BEFORE the directory itself. A bound run's worktree with no `.git`
    // link is being swept: git run in it finds the registered repo above it instead, and answers
    // about that checkout (an empty diff) or fails with no named error ("no merge base between
    // origin/main and HEAD"). Such a worktree is gone, checked before the read and again after it.
    const intact = () => worktreeIntact(resolved.session);
    if (typeof workdir !== 'string' || !intact()) return fromBranchOr409();
    // Narrowing is WORKTREE-scoped: a contained-but-outside-the-worktree path (extra write
    // root / repo root) is a valid FILE read but has no meaning as a diff pathspec — rejected
    // explicitly here rather than handing git a `../`-prefixed pathspec and surfacing its
    // "outside repository" error as a 500 (Copilot, #305).
    if (resolved.target !== undefined && !isInsideRoot(workdir, resolved.target)) {
      return reply.code(400).send({
        error: `\`path\` must be inside the run's worktree to diff: ${workdir}`,
      });
    }
    const rel = resolved.target === undefined ? undefined : relative(workdir, resolved.target);
    // crew#790: with no `?base=`, the baseline is the engine-recorded `base_commit` (the commit the
    // run's worktree forked from), not HEAD — a delivered run has committed its work, so a HEAD diff
    // read empty. Committed and uncommitted run work both show; `base` names it. A recorded base
    // that does not resolve in the worktree falls back to HEAD (the pre-#790 answer), never a 400 for
    // a parameter the caller did not send.
    const recordedBase = (resolved.session as { base_commit?: unknown }).base_commit;
    const defaultBase =
      (rawBase === undefined || rawBase === '') && typeof recordedBase === 'string' && isPlainRef(recordedBase) ? recordedBase : undefined;
    try {
      if (defaultBase !== undefined) {
        try {
          const read = await worktreeDiff(workdir, rel, defaultBase);
          if (!intact()) return fromBranchOr409();
          return { ...read, source: 'worktree' as const, base: defaultBase };
        } catch (err) {
          if (!(err instanceof UnresolvableDiffBaseError)) throw err;
        }
      }
      const read = await worktreeDiff(workdir, rel, rawBase);
      if (!intact()) return fromBranchOr409();
      return { ...read, source: 'worktree' as const };
    } catch (err) {
      // The worktree was removed WHILE this request ran (the delivered-worktree sweep, an engine
      // reap). Whatever git said — a spawn into the vanished cwd fails ENOENT (the 0.9.1 release
      // smoke), a git already running exits 128 "Unable to read current working directory" (the
      // 0.9.3 one) — a diff that failed over a worktree that is gone now serves the run branch, as
      // for a worktree that was already gone. A ref the CALLER named that does not resolve stays the
      // caller's 400 (codex r1). The `merge-base` literal names no ref: when the worktree is being
      // swept, its failure is the sweep's, not the caller's (crew#1057).
      const callersRef = err instanceof UnresolvableDiffBaseError && err.base !== MERGE_BASE_LITERAL;
      if (!callersRef && !intact()) return fromBranchOr409();
      return diffError(err);
    }
  });

  const maintenanceDrainBody = (err: MaintenanceDrainError) => ({ code: err.code, error: err.message, hint: err.hint });
  const MaintenanceSchema = z.strictObject({ drain: z.boolean() });
  app.get(`${V}/maintenance`, { config: { manifest: { responseType: 'MaintenanceState', statusCodes: [200] } } },
    async () => adapter.maintenanceState());
  app.post(`${V}/maintenance`, { config: { manifest: { requestType: 'MaintenanceRequest', responseType: 'MaintenanceState', statusCodes: [200, 400] } } }, async (req, reply) => {
    const parsed = MaintenanceSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const body: MaintenanceRequest = parsed.data;
    adapter.setDraining(body.drain);
    return adapter.maintenanceState();
  });

  // Registered repos → target-repo picker. Each carries `git_url` (studio#1012: the repo page's "This repository"
  // tracker row reads it), through the daemon's one origin reader (repo-origins.ts, crew#1744): the review's issue
  // link and the repo search read the same.
  app.get(`${V}/repos`, async () => ({ repos: await repoOrigins.list(() => adapter.listRepos()) }));

  app.delete(`${V}/repos/:id`, { config: { manifest: { responseType: 'UnregisterRepoResponse', statusCodes: [200, 404, 409, 501] } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const runIds = (await adapter.sessionsDetail())
      .filter((v) => v.session.repo_ref === id && !TERMINAL_RUN_STATUSES.has(v.session.status))
      .map((v) => v.session.id);
    if (runIds.length > 0) return reply.code(409).send({ code: 'repo_in_use', error: `Repository ${id} is held by non-terminal runs: ${runIds.join(', ')}`, runIds });
    if (!(await adapter.listRepos()).some((r) => r.id === id)) return reply.code(404).send({ code: 'repo_not_found' });
    try {
      if (!(await adapter.unregisterRepo(id))) return reply.code(404).send({ code: 'repo_not_found' });
      audit.record('repo.unregistered', actorOf(req), { detail: { repoId: id } });
      return { repoId: id, removed: true } satisfies UnregisterRepoResponse;
    } catch (err) {
      if (err instanceof RepoUnregisterUnsupportedError) return reply.code(501).send({ code: 'repo_unregister_unsupported', error: message(err) });
      // The engine's refusal names the runs or projects in its text (a lease taken after crew's check, or a project).
      const refused = /^(repo_in_use|repo_in_project): /u.exec(message(err));
      if (refused !== null) return reply.code(409).send({ code: refused[1], error: message(err) });
      throw err;
    }
  });

  // crew#1984 (wicked-core#2023, core#1043 part 3): a repo's own seat base image. The engine's single writer checks
  // the reference (a local image name: no flag, whitespace or shell text) and refuses an unknown repo, writing
  // nothing; crew bounds the body first and answers with the engine's updated entry, never a list read before it.
  const SeatBaseSchema = z.strictObject({ image: z.union([z.string().max(255), z.null()]) });
  app.put(`${V}/repos/:id/seat-base`, { config: { manifest: { requestType: 'SetRepoSeatBaseRequest', responseType: 'RepoEntry', statusCodes: [200, 400, 404, 501] } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = SeatBaseSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const body: SetRepoSeatBaseRequest = parsed.data;
    const image = body.image === null || body.image.trim() === '' ? null : body.image;
    try {
      const entry = await adapter.setRepoSeatBaseImage(id, image);
      audit.record('repo.seat_base_set', actorOf(req), { detail: { repoId: id, image } });
      return entry;
    } catch (err) {
      if (err instanceof RepoSeatBaseUnsupportedError) return reply.code(501).send({ code: 'repo_seat_base_unsupported', error: message(err) });
      // The engine's refusals, in its own words (wicked-core `repo::set_seat_base_image`).
      if (/^no registered repo /u.test(message(err))) return reply.code(404).send({ code: 'repo_not_found', error: message(err) });
      if (/is not a seat base image reference/u.test(message(err))) return reply.code(400).send({ code: 'seat_base_invalid', error: message(err) });
      throw err;
    }
  });

  /** Filing for an onboarding run: what `POST /runs` does for a launch, for the runs `POST /repos`
   *  and `POST /repos/:id/onboard` start (crew#496). The launch entry (`run.launched`, which dates
   *  the run and names who started it) is always written; with a `projectId` the run joins that
   *  project. The run is LIVE by then, so a filing failure is named in the answer, never a 4xx. */
  const recordOnboardingLaunch = async (
    req: { actor: Actor; log: { warn: (o: unknown, m?: string) => void } },
    runId: string,
    repoId: string,
    opts: { projectId?: string | undefined; channel?: string | undefined; actor?: string | undefined; autoCapture?: boolean | undefined },
  ): Promise<string | undefined> => {
    recordRunLaunched(audit, runTimingIndex, req.actor, runId, {
      workflow: 'onboarding',
      repoRef: repoId,
      ...(opts.autoCapture === false ? { autoCapture: false } : {}),
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts.channel !== undefined ? { channel: opts.channel } : {}),
      ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
    });
    if (opts.projectId === undefined) return undefined;
    try {
      const { member } = await adapter.projectMemberAttach(opts.projectId, 'crew.run', runId, { onboarding: true }, req.actor.id);
      projects.index.set(runId, opts.projectId);
      projects.bus?.emit(
        MEMBERSHIP_ATTACHED,
        { project_id: opts.projectId, member: { kind: 'crew.run', ref: runId }, actor: req.actor.id },
        membershipAttachedKey(opts.projectId, 'crew.run', runId, member.attached_at),
      );
      return undefined;
    } catch (err) {
      req.log.warn({ runId, projectId: opts.projectId }, `onboarding run filing failed: ${message(err)}`);
      return message(err);
    }
  };

  /**
   * crew#753: what refuses an onboarding launch, judged BEFORE anything is registered — so a
   * refused onboard leaves no repo row (core has no unregister). The same three intake refusals a
   * launch meets: a garden older than the minimum (422 `garden_required`), the state-home blocker
   * (409) and a base skill the handed generation lacks, e.g. no garden at all (422
   * `base_skill_refused`). `null` when the launch would be admitted.
   */
  const onboardRefusal = async (): Promise<{ status: number; body: unknown } | null> => {
    await skillsLanded();
    const garden = gardenRefusalBody();
    if (garden !== null) return { status: 422, body: garden };
    if (runtime.stateHome !== undefined) {
      const stateHome = await runtime.stateHome.refresh();
      if (stateHome.refusesLaunches) return { status: 409, body: stateHomeBlockerBody(stateHome) };
    }
    const posture = runtime.skills?.baseSkill() ?? null;
    if (posture !== null && !posture.present && posture.finding !== null) {
      return {
        status: 422,
        body: { code: 'base_skill_refused', error: posture.finding.message, baseSkill: posture, remedy: baseSkillRemedy(posture.inCatalog) },
      };
    }
    return null;
  };

  /**
   * crew#1019/#1030: local and remote registration is durable even when onboarding cannot launch
   * (core has no unregister). A registered repo returns 201 with `onboardRunId: null` and
   * `onboardError` on launch failure, so callers can attach it to their project and retry onboarding.
   */
  /**
   * Register (cloning a URL first) and launch onboarding, filing its run and (crew-0182) attaching the repo to
   * `projectId` through the one attach path ({@link attachRepoToProject}). THE body of `POST /repos`, shared with a chat's
   * onboarding proposal, so both behave identically. `runId` (internal, a proposal's identity) names the onboarding run.
   */
  const registerAndOnboard = async (
    data: { name: string; gitUrl?: string | undefined; rootPath?: string | undefined; projectId?: string | undefined; channel?: 'studio' | 'cli' | 'api' | undefined; actor?: string | undefined; autoCapture?: boolean | undefined },
    ctx: { actor: Actor; log: { warn: (o: unknown, m?: string) => void }; runId?: string; gitProtocols?: string },
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const refused = await onboardRefusal();
    if (refused !== null) return { status: refused.status, body: refused.body as Record<string, unknown> };
    const { name, gitUrl, projectId, channel, actor, autoCapture } = data;
    // First-run C1: `~/code/my-app` (the field's own example) is expanded; a relative or missing folder is refused in plain words.
    let rootPath = data.rootPath;
    if (rootPath !== undefined && rootPath !== '') {
      const read = readRepoPath(rootPath);
      if (!read.ok) return { status: 400, body: { code: read.code, error: read.error } };
      rootPath = read.path;
    }
    // (DES-PM-001 Q-PM2) Re-pointing an existing repo id at another checkout keeps its projects and tracker links.
    const repointed = await reRegisterRefusal(ctx.actor, name, rootPath, Boolean(gitUrl), () => adapter.listRepos());
    if (repointed !== null) return { status: repointed.status, body: repointed.body as Record<string, unknown> };
    let repo: RepoEntry | undefined;
    let runId: string;
    try {
      if (gitUrl) {
        // Remote: clone to rootPath (if provided) or the state-home-derived repos root,
        // register, and launch onboarding run.
        repo = ctx.gitProtocols !== undefined
          ? await adapter.cloneAndRegister(name, gitUrl, rootPath, { allowProtocols: ctx.gitProtocols })
          : await adapter.cloneAndRegister(name, gitUrl, rootPath);
      } else {
        // Local: register then launch onboarding run.
        repo = await adapter.registerRepo(name, rootPath!);
      }
      runId = ctx.runId !== undefined ? await adapter.launchOnboardingRun(repo.id, name, ctx.runId) : await adapter.launchOnboardingRun(repo.id, name);
    } catch (err) {
      if (repo === undefined) return { status: 400, body: registerFailure(message(err), gitUrl ? undefined : rootPath, undefined, Boolean(gitUrl)) as Record<string, unknown> };
      ctx.log.warn({ repoId: repo.id }, `repo registered but onboarding launch failed: ${message(err)}`);
      // No run exists to record or file (crew#1019); the repo still joins its project.
      const failure = onboardFailure(message(err));
      const attach = await attachToProject(repo.id, projectId, ctx.actor, channel);
      return { status: 201, body: { repo, onboardRunId: null, onboardError: failure.error, ...(failure.code !== undefined ? { onboardErrorCode: failure.code, missingTool: failure.tool } : {}), ...attach } };
    }
    const projectAttachError = await recordOnboardingLaunch(ctx, runId, repo.id, { projectId, channel, actor, autoCapture });
    const attach = await attachToProject(repo.id, projectId, ctx.actor, channel);
    const errors = [...new Set([projectAttachError, attach.projectAttachError].filter((e): e is string => e !== undefined))];
    return { status: 201, body: { repo, onboardRunId: runId, ...(attach.projectAttached === true ? { projectAttached: true } : {}), ...(errors.length > 0 ? { projectAttachError: errors.join('; ') } : {}) } };
  };
  /** crew-0182: the repo joins `projectId` (`crew.repo`) the one way every surface does; a refusal is named, never thrown. */
  const attachToProject = async (repoId: string, projectId: string | undefined, actor: Actor, channel: 'studio' | 'cli' | 'api' | undefined): Promise<{ projectAttached?: true; projectAttachError?: string }> => {
    // A repo joins a project only by a person (DES-PM-001 Q-PM2): an agent's projectId files the run, as before.
    if (projectId === undefined || projectId === DEFAULT_PROJECT_ID || !mayAttachRepo(actor)) return {};
    try {
      await attachRepoToProject(adapter, projects, { projectId, repoId, actor, ...(channel !== undefined ? { attachedBy: channel } : {}) });
      return { projectAttached: true };
    } catch (err) {
      return { projectAttachError: message(err) };
    }
  };

  app.post(`${V}/repos`, { config: { manifest: { requestType: 'RegisterRepoBody', statusCodes: [201, 400, 409, 422, 503] } } }, async (req, reply) => {
    const parsed = RegisterRepoSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    if (parsed.data.create === true) {
      // DES-APPS-001 (K2a): `<apps root>/<name>`, `git init` with one empty commit, registered; an empty
      // tree has nothing to onboard. A taken (or reserved) name is refused with a suggestion.
      const store = runtime.apps;
      if (store === undefined) return reply.code(503).send({ code: 'apps_unavailable', error: 'this daemon has no apps root to make a repo in' });
      const name = parsed.data.name;
      try {
        const { repo } = await store.createRepo(name);
        audit.record('repo.created', actorOf(req), { detail: { repoId: repo.id, name } });
        // crew-0182: a projectId puts the new repo in the project, as for every other registration (no onboarding).
        const attach = await attachToProject(repo.id, parsed.data.projectId, actorOf(req), parsed.data.channel);
        return reply.code(201).send({ repo, onboardRunId: null, ...attach });
      } catch (err) {
        if (err instanceof AppStoreError) return reply.code(err.status).send({ code: err.code, error: err.message, ...err.extra });
        // A registration the engine refused: the repo was removed again, nothing is left.
        return reply.code(400).send({ error: message(err) });
      }
    }
    const out = await registerAndOnboard(parsed.data, { actor: actorOf(req), log: req.log });
    return reply.code(out.status).send(out.body);
  });

  // Return the onboarding run id for a repo (so the UI can navigate to it).
  app.get(`${V}/repos/:id/onboard`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const runId = adapter.getOnboardRunId(id) ?? null;
    return reply.code(200).send({ runId });
  });

  // Re-run (or run for the first time) the onboarding workflow for a registered repo.
  app.post(`${V}/repos/:id/onboard`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;
    const body = OnboardBodySchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send(invalidBody(body.error, 'Invalid request body'));
    const refused = await onboardRefusal();
    if (refused !== null) return reply.code(refused.status).send(refused.body);
    let runId: string;
    try {
      runId = await adapter.launchOnboardingRun(repo.id, repo.name);
    } catch (err) {
      const failure = onboardFailure(message(err));
      return reply.code(400).send({ error: failure.error, ...(failure.code !== undefined ? { code: failure.code, missingTool: failure.tool } : {}) });
    }
    const projectAttachError = await recordOnboardingLaunch({ actor: actorOf(req), log: req.log }, runId, repo.id, body.data);
    return reply.code(201).send({ runId, ...(projectAttachError !== undefined ? { projectAttachError } : {}) });
  });

  // crew#825: what a workflow launch WOULD append — the same reading `POST /runs` does, before Send,
  // so the composer shows "N linked issues will be appended (≈K chars)" with a way to leave one out
  // (`excludeLinkedIssues`). Read-only: nothing launches, nothing is stored.
  const LinkedIssuesPreviewSchema = z.strictObject({
    problem: z.string().min(1),
    repoRef: z.string().min(1).optional(),
    excludeLinkedIssues: ExcludeLinkedIssuesSchema,
    // (DES-PM-001 §3.2) The project the launch would be filed in: its tracker set reads the refs.
    projectId: z.string().min(1).max(128).optional(),
  });
  app.post(
    `${V}/linked-issues/preview`,
    { config: { manifest: { requestType: 'LinkedIssuesPreviewBody', responseType: 'LinkedIssuesPreviewResponse', statusCodes: [200, 400] } } },
    async (req, reply) => {
      const parsed = LinkedIssuesPreviewSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      const b = parsed.data;
      // The launch's own best-effort contract (codex on this PR): a resolver fault launches on the
      // intent alone, so the preview answers "nothing appended" and says why — never a 500.
      try {
        const root = b.repoRef !== undefined ? await repoRootOf(b.repoRef) : undefined;
        const linked = await readLinkedIssues(b.problem, root, b.repoRef, b.excludeLinkedIssues ?? [], b.projectId ?? null);
        return { issues: linked.issues, appendedChars: linked.block === null ? 0 : linked.block.length + 2 };
      } catch (err) {
        req.log.warn(`linked-issue preview failed; a launch would run on the intent alone: ${message(err)}`);
        return { issues: [], appendedChars: 0, error: `linked issues could not be read: ${message(err)} — a launch now runs on the intent alone` };
      }
    },
  );

  /**
   * (DES-CHAT-FIRST-001 C3, DES-CATALOG-002 §4.6) THE launch: the whole launch policy and provenance path of
   * `POST /runs`, shared by that route and every other launcher of a run (a chat job proposal's Go, a reshape). The
   * route parses nothing itself: the body is checked here, by the same schema, so no launcher has a side path.
   * `internal` carries what only crew may set (never a client field): the proposal a run was launched from.
   */
  /** What a shape is judged against: the engine's served defs, presets and phase catalog (DES-CATALOG-002 §4.4). */
  const shapeReads: ShapeReads = {
    defs: () => adapter.listWorkflows(),
    presets: (projectId) => adapter.listPresets(projectId),
    entries: () => adapter.catalog(),
  };
  /** (CS4) A chat's project, as its proposals read it (`null`: Unfiled, or the chat is unknown). */
  const chatProposalsProjectOf = (chatId: string): string | null => {
    const p = chatScopes.get(chatId)?.projectId ?? chatHistory?.stateOf(chatId)?.projectId ?? null;
    return p === null || p === DEFAULT_PROJECT_ID ? null : p;
  };
  /** crew#1429: a run's staged documents folder goes with the run (a refused launch, an archive). Logged, never fatal:
   *  the run's own outcome stands. */
  const freeStagedDocuments = (runId: string, archived: boolean): void => {
    if (runtime.runDocumentsRoot === undefined) return;
    try {
      removeStagedDocuments(runId, runtime.runDocumentsRoot, archived);
    } catch (err) {
      app.log.warn(`[runs] staged documents of ${runId} not removed: ${message(err)}`);
    }
  };
  /**
   * (CS4) The documents an earlier run was given, to be authorised and staged again for its retry: its tokens and chat
   * from its staged manifest, hash-checked. `null` = it had none; `'unreadable'` = it had some that can't be read back.
   */
  const stagedTokensOf = (runId: string, root: string): { chatId: string; tokens: string[] } | null | 'unreadable' | 'removed' => {
    const staged = stagedDocumentsOf(runId, root);
    if (staged === null) {
      if (stagedDocumentsRemoved(runId, root)) return 'removed';
      try {
        readFileSync(join(root, runId, 'records', 'MANIFEST.json'));
      } catch {
        return null;
      }
      return 'unreadable';
    }
    try {
      const m = JSON.parse(readFileSync(join(staged.records, 'MANIFEST.json'), 'utf8')) as { chat?: unknown };
      const tokens = [...new Set(staged.files.filter((f) => f.derived === undefined).map((f) => f.token))];
      return typeof m.chat === 'string' && tokens.length > 0 ? { chatId: m.chat, tokens } : 'unreadable';
    } catch {
      return 'unreadable';
    }
  };
  const launchRun = async (raw: unknown, ctx: LaunchContext): Promise<LaunchReply> => {
    const reply = new LaunchReply();
    const req = { body: raw, log: ctx.log, actor: ctx.actor };
    const parsed = LaunchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    const b = { ...parsed.data };
    // A direct job can retain a live transcript. Only its opener may create that link in a team.
    if (b.chatId !== undefined && chatHiddenFrom(chatRunPrivacy, b.chatId, req.actor.id)) {
      return reply.code(404).send({ error: 'Source chat not found' });
    }
    // (DES-STANDIN-001 §3.8) Consent to stand-ins is a person's: a worker's or agent's bearer may only inherit the
    // consent a person already gave (the `standInReview` setting), never send its own.
    if (b.standIns === true && !isHumanOperator(req.actor)) {
      return reply.code(403).send({ code: 'human_operator_only', error: `only a person can consent to stand-in checks (standIns); you are ${req.actor.kind}/${req.actor.trust}` });
    }
    // Taking a check off a job is a person's, as it is at a gate (`skip_qe`). `ctx.actor` is who asked: a chat job's or a
    // reshape's Start is launched as the person who pressed it, so a check they waived is carried on for them.
    const waives = b.skipQeAcceptance !== undefined ? 'skipQeAcceptance' : b.reducedAssurance === true ? 'reducedAssurance' : null;
    if (waives !== null && !isHumanOperator(req.actor)) {
      audit.record('run.launch_refused', req.actor, { detail: { reason: 'human_operator_only', field: waives, ...(b.workflow !== undefined ? { workflow: b.workflow } : {}) } });
      const what = waives === 'skipQeAcceptance' ? 'skip QE acceptance' : 'start a job without an independent reviewer';
      return reply.code(403).send({
        code: 'human_operator_only',
        error: `only a person can ${what} (${waives}); you are ${req.actor.kind}/${req.actor.trust}. Nothing was started. Leave ${waives} out to start the job with its checks, or ask a person to start it.`,
      });
    }
    // (crew#1323) Only a person names a program to run on this host: a step's own command is refused, and a seat record
    // is the daemon's (whatever the caller sent under that key).
    const program = b.plan !== undefined ? planProgramRefusal(req.actor, b.plan.steps) : null;
    if (program !== null) return reply.code(403).send(program);
    if (b.clisJson !== undefined && !isHumanOperator(req.actor)) {
      await rosterWithStanding.ready?.();
      const seats = rosterForActor(req.actor, b.clisJson, () => rosterWithStanding({ launch: true }));
      if ('refusal' in seats) return reply.code(400).send(seats.refusal);
      b.clisJson = seats.clisJson;
    }
    // DES-CATALOG-002 §4.4: the words as the person gave them, before crew's framing line (the envelope's `words`, which
    // a reshape relaunches from), with any block an earlier launch appended taken out.
    const envelopeWords = stripLinkedIssues(stripRulesBrief(b.problem));
    // The shape as judged, re-judged just before the engine is called (the awaits between can see a preset saved).
    let shapeChecked: { shape: import('../core/types.js').LaunchShape; target: LaunchTarget; resolution: string } | null = null;
    // DES-CATALOG-002 §4.4: a shape is judged against the CURRENT catalog and this launch's own target before anything is
    // read or committed; its framing line (and depth) goes first in the brief, crew's, never the client's.
    if (b.shape !== undefined) {
      const target: LaunchTarget = ctx.target === 'compose'
        ? { kind: 'compose' }
        : b.workflow !== undefined && DEMO_PRESETS.includes(b.workflow)
          ? { kind: 'demo' }
          : { kind: 'run', workflow: b.workflow };
      if (ctx.target !== 'compose' && b.plan !== undefined) {
        return reply.code(400).send({ code: 'shape_mismatch', error: 'a shape names a card, and a launch with its own plan runs no card' });
      }
      let served: Awaited<ReturnType<typeof servedFor>>;
      try {
        served = await servedFor(shapeReads, b.projectId);
      } catch (err) {
        return reply.code(409).send({ code: 'catalog_unavailable', error: message(err) });
      }
      const verdict = checkLaunchShape(launchShapeOf(b.shape), target, served);
      if (!verdict.ok) return reply.code(verdict.code).send(verdict.body);
      shapeChecked = { shape: launchShapeOf(b.shape), target, resolution: verdict.resolved.resolved.resolution };
      b.problem = withBriefLines(b.problem, verdict.lines);
    }
    // The demo preset launches only from POST /projects/:id/demo (api/recording.ts), which mints the run's
    // demo root and brief first: launched here directly it would have neither.
    if (b.workflow !== undefined && DEMO_PRESETS.includes(b.workflow) && (b.sessionId === undefined || !demoLaunchRoots.has(b.sessionId))) {
      return reply.code(400).send({
        error: 'the demo preset launches from POST /projects/:id/demo, which makes its demo root and brief; POST /runs does not take it directly',
      });
    }
    // wicked-core#411 / crew#497: the state-home blocker, judged BEFORE anything is resolved or
    // committed. While the handed skills snapshot derives a state home with an entry the worker
    // Read fence cannot classify, the engine refuses this launch at intake (and an engine before
    // that fix refused it at the run's first worker, after councils and the intake gate) — so the
    // daemon answers the typed 409 itself, naming every entry and the remedy, until they are gone.
    // Re-surveyed per launch: the entries named are the ones there NOW — after the skills ladder
    // decided the snapshot (crew#1145), which the survey and the garden check below both read.
    await skillsLanded();
    if (runtime.stateHome !== undefined) {
      const stateHome = await runtime.stateHome.refresh();
      if (stateHome.refusesLaunches) {
        return reply.code(409).send(stateHomeBlockerBody(stateHome));
      }
    }
    // crew#753: a garden older than the minimum refuses the launch by name (found vs required).
    const garden = gardenRefusalBody();
    if (garden !== null) return reply.code(422).send(garden);
    // A run on a repo whose folder is gone could only fail at its first worktree or floor, with the
    // spawn's ENOENT for a reason: refused here by name, before the engine sees it.
    // A registry that cannot be read here refuses nothing: the engine judges the ref as before.
    if (b.repoRef !== undefined) {
      let target: RepoEntry | undefined;
      try {
        target = (await adapter.listRepos()).find((r) => r.id === b.repoRef);
      } catch {
        target = undefined;
      }
      if (target !== undefined && refusedMissingFolder(target, reply)) return reply;
    }
    // crew#645: an expired login reads signed out BEFORE routing — wait (bounded) for every seat's
    // missing or stale login check, so the standing below is the seats' own answer.
    if (b.clisJson === undefined) await rosterWithStanding.ready?.();
    const input: LaunchRunInput = {
      // (xreview r1 on S1) An inherited rules block never rides a relaunch, workflow or free text: the workflow path
      // below lists the rules afresh; a free-text launch carries none (its planner would turn rule lines into units).
      problem: stripRulesBrief(b.problem),
      sessionId: b.sessionId ?? randomUUID(),
      // The default roster carries crew's STANDING (wave 6, the crew half of F-7R2-006): the adapter
      // translates `council_eligible: false` into the engine's per-seat bench verdict at launch
      // (`core/engine-roster.ts`), so a signed-out seat is never convened, never a judge.
      // (operator ruling 2026-10-11) …minus the opt-in seats (opencode): a launch gets one only
      // when it names it.
      clisJson: b.clisJson ?? JSON.stringify(launchRosterNaming(rosterWithStanding({ launch: true }), b.primary)),
    };
    // A capture launch (api/capture.ts) reads its materials from a per-run inbox outside every
    // sandbox: the capture route registered it under the run id it minted.
    // (DES-TEAMING-002 §8.1) The operator's lead-agent choice: crew owns eligibility, the engine
    // owns the pick. A key that is not in the launch roster, or names a seat the roster marks
    // signed out, is refused here by name — never handed to the engine to fall back silently.
    if (b.primary !== undefined) {
      const refusal = primaryRefusal(b.primary, input.clisJson);
      if (refusal !== null) return reply.code(400).send({ error: refusal });
      input.primary = b.primary;
    }
    // Two seats of one CLI are one helper for every check (`core/seat-login.ts`): the question below is asked of, and the
    // run launched on, one seat per CLI. A reduced launch waived the check, so its roster stays as sent. A review of a
    // change cuts its roster after the change's authors are off it: the seat cut here could be the author's own record.
    let leftOut: SeatLeftOut[] = [];
    const oneSeatPerCli = (): Record<string, unknown> | null => {
      if (b.reducedAssurance === true) return null;
      const one = oneSeatPerLoginJson(input.clisJson, [b.primary, ...(ctx.helperGateSeats ?? [])]);
      const chosen = one.leftOut.find((s) => ctx.helperGateSeats?.includes(s.seat) === true);
      if (chosen !== undefined) {
        return { code: 'helper_gate_unavailable', error: `${chosen.why} Choose a reviewer that runs a different CLI.`, leftOut: one.leftOut };
      }
      input.clisJson = one.clisJson;
      leftOut = one.leftOut;
      return null;
    };
    if (b.workflow !== REVIEW_CHANGE_WORKFLOW) {
      const refusal = oneSeatPerCli();
      if (refusal !== null) return reply.code(409).send(refusal);
    }
    const captureRoot = captureLaunchRoots.get(input.sessionId);
    if (captureRoot !== undefined) input.extraWriteRoots = [captureRoot];
    // A demo launch (api/recording.ts, DES-DEMO-RECORD-001 §3.2): the demo root is the run's evidence root (the
    // engine's Tools record under it); the plan directory is its ONLY write root; the probe (and the review
    // sheets, when the rows may reach a model) are read-only mounts.
    const demo = demoLaunchRoots.get(input.sessionId);
    if (demo !== undefined) {
      input.extraWriteRoots = [demo.write];
      input.extraReadRoots = demo.read;
      input.demoRoot = demo.root;
    }
    if (b.entityMode !== undefined) input.entityMode = b.entityMode;
    // F-E2E-030: only the explicit `'auto'` opts out of the engine's deliver gate. `'human'` and
    // an omitted field both leave `autoDeliver` off the input — the gate is the engine's default,
    // so the wire never has to say "gate me" to be gated.
    // The daemon's QE acceptance setting, read ONCE for this launch: the deliverGate check below and
    // the skip handed to the engine come from the same reading (core/qe-acceptance-setting.ts).
    // An addon without the QE decision enforces none, so the setting has nothing to skip on it.
    const qeMode = addonSupportsQeOverride() ? await qeAcceptanceNow() : 'required';
    const qeRequired = b.deliverGate === 'auto' || qeMode === 'off' ? await launchRequiresQe(adapter, b.workflow, b.projectId) : false;
    const settingSkip = qeSettingSkipReason(qeMode, { skipQeAcceptanceReason: b.skipQeAcceptance?.reason, forceQeAcceptance: b.forceQeAcceptance }, qeRequired);
    if (b.deliverGate === 'auto') {
      // wicked-core#850 EX-03: a workflow that requires QE acceptance delivers only through the deliver
      // gate, where crew checks the verdict. Unattended delivery would push before anyone could.
      // QE-IN-APP-WORKFLOWS: an explicit operator skip leaves no verdict to check, so it may. A name
      // the engine resolves to a built-in preset that requires QE acceptance is judged by that preset
      // (the engine resolves a preset before any def, so a def of the same name never speaks for it).
      // The daemon's `qeAcceptance: 'off'` setting skips it the same way (resolved once, above, and
      // handed to the engine with this launch), unless this launch forces QE acceptance.
      // Refused on the CONSERVATIVE reading (a built-in QE name or a QE def counts even when a project
      // preset shadows it now): only an explicit or setting skip lets QE work deliver unattended.
      if (mayRequireQe(adapter, b.workflow, qeRequired) && b.skipQeAcceptance === undefined && settingSkip === undefined) {
        // `code` is the same stable token a refused delivery carries (QeAcceptanceRefusal.code), so a
        // client can say "this failed because QE acceptance is required" without parsing the sentence.
        return reply.code(400).send({
          code: QE_ACCEPTANCE_REQUIRED_CODE,
          error:
            `workflow ${b.workflow} requires QE acceptance (required_instruments: qe_acceptance), so it delivers only ` +
            'through the deliver gate, where the verdict is checked — deliverGate: "auto" cannot apply to it ' +
            '(unless the launch explicitly skips QE acceptance with a reason: skipQeAcceptance)',
        });
      }
    }
    if (b.repoRef !== undefined) input.repoRef = b.repoRef;
    if (b.workflow !== undefined) input.workflow = b.workflow;
    // DES-TEAMING-002 T3: the plan is the ENGINE's to propose, score, floor and gate — crew
    // forwards the command and publishes nothing (§4.0).
    if (b.plan !== undefined) input.plan = toLaunchPlan(b.plan);
    if (b.projectId !== undefined) {
      input.projectId = b.projectId;
      // A project is a CONTEXT (crew#326): a run filed into one should see the project's whole
      // co-located graph, not just its own repo's. Resolved — never REFRESHED — at launch: a
      // launch that silently indexed N repos would block this response for as long as the slowest
      // of them takes, so a missing or stale graph degrades to the repo graph and says why.
      //
      // The decision is recorded either way. "This run sees the project" and "this run sees one
      // repo, because X" are both facts about what the run could observe, and the second is the one
      // an operator needs when a worker reports that a sibling repo does not exist.
      const decision = await resolveProjectGraphBinding(adapter, b.projectId, b.repoRef);
      if (decision.binding !== null) input.projectGraph = decision.binding;
      req.log.info(
        { runId: input.sessionId, projectId: b.projectId, repoRef: b.repoRef ?? null },
        `run ${input.sessionId}: ${decision.reason}`,
      );
    }
    // (studio#1150) The launch's human gates — power, the posture the engine keeps, delivery and its gate — are ONE
    // decision (`core/launch-posture.ts`), the same one `POST /runs/preview` answers for this body, so a launch form
    // shows what the run keeps. The rules (crew#393 delivery, DES-POWER-MODE, F-E2E-030) are documented there.
    const posture = await launchPosture(b, postureFacts, { powerRequired: ctx.powerRequired });
    let deliver: 'pr' | 'none' = posture.resolvedDeliver;
    const deliverDefaulted = posture.deliverDefaulted;
    if (deliver === 'pr') input.deliver = 'pr';
    if (posture.autoDeliver) input.autoDeliver = true;
    // wicked-core#850 EX-01/EX-02: forwarded only when the caller sent it — crew never waives
    // assurance on anyone's behalf (a one-CLI launch that did not is TOLD so in its answer, below).
    if (b.reducedAssurance === true) input.reducedAssurance = true;
    if (ctx.rigorProfile !== undefined) input.rigorProfile = ctx.rigorProfile;
    if (ctx.helperGateSeats !== undefined) input.helperGateSeats = ctx.helperGateSeats;
    const { powerNotice, humanConfirmNotice } = posture;
    // A chat job's power Start is never run phased in its place (the person chose no plan review for a power run).
    if (posture.powerRefusal !== null) {
      return reply.code(409).send({ code: 'power_unavailable', error: posture.powerRefusal });
    }
    if (posture.humanConfirm !== undefined) input.humanConfirm = posture.humanConfirm;
    if (posture.power) {
      input.power = true;
      // DES-LEARN §3.3 / wicked-core#1216: the orchestrator talks to the person in their personality
      // for this project (the project's override, else theirs). The engine hands it to the
      // orchestrator only; reviewers, judges and QE never hear it.
      const { voice } = voiceFor(b.projectId);
      if (voice !== undefined) input.voice = voice;
    }
    // QE-IN-APP-WORKFLOWS: the operator's explicit skip (with its reason) or force — forwarded only
    // when sent, never inferred.
    if (b.skipQeAcceptance !== undefined) input.skipQeAcceptanceReason = b.skipQeAcceptance.reason;
    else if (settingSkip !== undefined) input.skipQeAcceptanceReason = settingSkip;
    if (b.domainScope !== undefined) {
      // (J6 K1) The scope rides to the run's domain-run step through the engine (core writes it to the step's
      // private channel); an addon that would drop it is refused by name, before anything launches.
      if (!addonSupportsDomainScope()) {
        return reply.code(409).send({ code: 'engine_too_old', error: 'this engine cannot carry a domain model run\'s scope; upgrade wicked-crew so its pinned wicked-core-ts is used' });
      }
      input.domainScopeJson = domainScopeJsonOf(b.domainScope);
    }
    if (b.forceQeAcceptance === true) input.forceQeAcceptance = true;
    let reviewChange: { target: unknown; provenance: string; runs: string[]; excluded: string[]; headSha: string | null } | undefined;
    if (b.workflow === REVIEW_CHANGE_WORKFLOW) {
      if (b.deliver === 'pr' || b.revisesPr !== undefined) {
        return reply.code(400).send({ error: 'a review posts nothing and never delivers' });
      }
      if (b.repoRef === undefined) return reply.code(400).send({ error: 'review-change needs repoRef' });
      const root = await repoRootOf(b.repoRef);
      if (root === undefined) return reply.code(404).send({ error: `repoRef names an unknown repo: ${b.repoRef}` });
      const ex = await reviewChangeExclusion(envelopeWords, reviewChangeDeps(b.repoRef, root));
      if (!ex.ok) return reply.code(409).send({ code: ex.code, error: ex.error });
      if (ex.baseRef?.startsWith('commit:') === true && !addonSupportsCommitBase()) {
        return reply.code(409).send({ code: 'engine_too_old', error: 'this engine cannot start a review at a named commit: that needs a wicked-core-ts with Core.supportsCommitBase. Nothing was started. Review the branch or the pull request that holds the commit instead, or upgrade the engine' });
      }
      const excluded = b.reducedAssurance === true ? [] : ex.excludeSeats;
      if (b.reducedAssurance !== true) {
        let parsed: unknown;
        try { parsed = JSON.parse(input.clisJson); } catch { parsed = null; }
        if (!Array.isArray(parsed)) return reply.code(400).send({ error: 'review-change needs clisJson to be a roster array' });
        // What an author runs is read from this launch's seats and from every installed one.
        const known = [...(parsed as unknown[]), ...rosterWithStanding()];
        const roster = rosterWithout(parsed, excluded, known);
        const canWork = roster.some((seat) => {
          if (typeof seat !== 'object' || seat === null) return false;
          const s = seat as Record<string, unknown>;
          const health = (toEngineSeat(s) as { health?: { usable?: unknown } }).health;
          return typeof s['key'] === 'string' && s['key'].trim() !== '' && s['work_eligible'] !== false &&
            s['seat_eligible_for_work'] !== false && s['signed_in'] !== false && s['auth'] !== 'signed_out' && health?.usable !== false;
        });
        if (!canWork) {
          return reply.code(409).send({
            code: 'no_independent_reviewer',
            error: `Every available seat (${ex.excludeSeats.join(', ')}) wrote part of this change, so none can review it independently. Sign in another seat, or start it again in reduced assurance (the authors review their own change, labelled on the run and every gate). ${noStandInsWhy('review')}`,
            excluded: ex.excludeSeats,
            retryWith: { reducedAssurance: true },
          });
        }
        const unknown = unknownCliAuthors(excluded, known);
        if (unknown.length > 0) {
          return reply.code(409).send({
            code: 'no_independent_reviewer',
            error: `Crew no longer has a record of ${unknown.join(', ')}, which wrote part of this change, so it can't tell whether a remaining seat runs the same CLI. Add that seat back, or start it again in reduced assurance (the review is labelled as not independent on the run and every gate). ${noStandInsWhy('review')}`,
            excluded: ex.excludeSeats,
            retryWith: { reducedAssurance: true },
          });
        }
        input.clisJson = JSON.stringify(roster);
        input.excludeSeats = sameCliKeys([...new Set([...(input.excludeSeats ?? []), ...excluded])], known);
        if (input.primary !== undefined) {
          const refusal = primaryRefusal(input.primary, input.clisJson);
          if (refusal !== null) return reply.code(400).send({ error: refusal });
        }
        const refusal = oneSeatPerCli();
        if (refusal !== null) return reply.code(409).send(refusal);
      }
      const lines = ex.briefLines.map((line) => b.reducedAssurance === true && line === ex.label
        ? "reduced assurance: the change's authors may review it" : line);
      // The workflow decoration below rebuilds input.problem from b.problem: retain these lines in both.
      b.problem = withBriefLines(stripLinkedIssues(b.problem), lines);
      input.problem = withBriefLines(input.problem, lines);
      if (ex.baseRef !== undefined) input.baseRef = ex.baseRef;
      reviewChange = { target: ex.target, provenance: ex.provenance, runs: ex.runs, excluded, headSha: ex.headSha };
    }
    // (DES-STANDIN-001 §4, K2a) THE STAND-IN CHOICE, before anything is written: the engine's preflight says which
    // independent roles this launch's roster is short of, on the shape it would take. Short with no consent → the 409
    // the launcher's caller draws as the choice; with consent (the person's `standIns`, or the `standInReview:
    // 'always'` setting) the run launches stand-in-aware and fills a short role with a labelled stand-in. A review
    // (review-change, the prepared reviews, run-evals), a demo and a reduced launch keep today's path (K2a scope).
    // (crew#1884) One classifier with a schedule and a chat card (`stand-in-scope.ts`).
    const noStandIns = noStandInsKind(b.workflow);
    const standInEligible = b.reducedAssurance !== true && reviewChange === undefined && noStandIns === null;
    const standInsSupported = typeof adapter.supportsStandIns === 'function' && adapter.supportsStandIns();
    if (b.standIns === true && !standInEligible) {
      // (crew#1884) Said why: a review needs a reviewer who did none of the work, the evals are computed, a demo keeps
      // its own review (a reduced launch beside standIns is the schema's 400, before this).
      const why = noStandInsWhy(noStandIns ?? 'review');
      return reply.code(400).send({ code: 'stand_ins_refused', error: `This launch does not take stand-ins (standIns). ${why}` });
    }
    if (b.standIns === true && !standInsSupported) {
      return reply.code(501).send({ error: 'stand-in checks need a wicked-core-ts that carries them (Core.independencePreflight and grantStandIns); upgrade the engine' });
    }
    // A draining daemon refuses the launch before it asks anything (the choice would only lead to the 503).
    if (typeof adapter.isDraining === 'function' && adapter.isDraining()) return reply.code(503).send(maintenanceDrainBody(new MaintenanceDrainError()));
    if (standInEligible && standInsSupported) {
      const saved = await Promise.resolve().then(() => adapter.getSettings()).catch(() => undefined);
      const consent = consentFor(b.standIns === true, saved?.standInReview, `${req.actor.id} (${req.actor.kind})`, Date.now(), saved?.standInConsent);
      // The launcher that can show the choice asks the preflight with or without consent (codex r1 on b7-standin):
      // consent answers only the choice; a role no signed-in helper can stand in for is no_usable_helper either way.
      let preflight: ReturnType<typeof readPreflight> = null;
      let unverifiedLeftOut = true;
      if (ctx.standInChoice === true) {
        try {
          // (crew#2230) A seat whose login nobody verified (`auth: 'unknown'`) is not an independent checker: the
          // preflight reads the roster without it, so a one-seat install is asked before a run exists.
          preflight = readPreflight(await adapter.independencePreflight({ ...input, clisJson: benchUnverifiedSeats(input.clisJson, input.primary) }));
          // Nothing verified is left: an unverified seat is then the only helper there is, so the roster is read as it
          // always was (a one-seat install whose one seat reads `unknown` is asked the stand-in question as before).
          if (preflight !== null && preflight.signedIn.length === 0 && hasUnverifiedSeat(input.clisJson, input.primary)) {
            preflight = readPreflight(await adapter.independencePreflight(input));
            unverifiedLeftOut = false;
          }
        } catch (err) {
          // The engine refuses the shape as the launch would: the launch's own refusal, before anything is written.
          return reply.code(400).send({ error: `the launch was refused: ${message(err)}` });
        }
        // No helper signed in at all: the engine's own launch refusal (`no_eligible_seat`) names each benched seat, its
        // cause and the remedy; there is nothing a stand-in could stand in from.
        // (crew#1932) No plan and no workflow: the engine plans one unit with no review step (`resolve_launch_plan`'s
        // (None, None)), so the launch asks nothing; a check the work calls for still holds at the aware run's gate.
        const oneStep = input.plan === undefined && input.workflow === undefined && input.power !== true;
        const refusal = preflight === null || preflight.signedIn.length === 0 ? null : preflightRefusal(preflight, oneStep);
        if (refusal !== null && (consent === null || refusal.code === 'no_usable_helper')) {
          return reply.code(409).send(leftOut.length === 0 ? refusal : { ...refusal, error: `${leftOutWords(leftOut)} ${refusal.error}`, leftOut });
        }
        // (crew#2230, crew#2245) The question was asked of the roster without its unverified logins. When that roster is NOT
        // short, the run launches on it: those seats are benched (as a signed-out one is), so no unit is planned on a seat
        // that is not a verified checker (it was planned as the distinct evaluator, or on a unit needing skills it cannot
        // be handed, with two verified seats able to take the role). A planless one-step launch asks nothing, so its roster is
        // kept as read (the unverified seat may be the only judge its gate has). Short and consented: benched, as before.
        const sufficient = !oneStep && refusal === null && preflight !== null && preflight.signedIn.length > 0;
        if (unverifiedLeftOut && ((refusal !== null && consent !== null) || sufficient) && hasUnverifiedSeat(input.clisJson, input.primary)) {
          input.clisJson = benchUnverifiedSeats(input.clisJson, input.primary);
        }
      }
      if (consent !== null) {
        input.standInAware = true;
        input.standIn = consent;
      } else if (preflight !== null || ctx.standInAware === true) {
        // Not short (or not asked): launched aware, so a short or lost seat holds at the stand-in gate instead of failing.
        input.standInAware = true;
      }
    }
    // An aware run can lose a real reviewer after starting. Keep the accessible models with the
    // launch so retry and a daemon restart have the same alternate-model decision.
    if (input.standInAware === true) {
      const models = await readStandInReviewModels(input.clisJson);
      if (Object.keys(models).length > 0) input.standInReviewModels = models;
    }
    // DES-L9 / crew#550 — REVISION: `revisesPr` names an OPEN same-repository pull request whose
    // head branch becomes the run's base (`baseRef`, crew-internal → the engine's
    // `LaunchSpec.base_ref`) and the push target of the composed deliver phase — the PR gains
    // exactly the run's commits, no second PR. Resolved HERE via `gh pr view` (5 s; the engine has
    // no GitHub client) and refused by name on anything but OPEN + same repo. Judged AFTER the
    // deliver resolution (F5): a launch this daemon resolved to `none` (deliverDefault) has no
    // phase to push with — a revision that pushes nothing would be a silent no-op.
    let revisesPr: { number: number; headRef: string; url: string } | undefined;
    if (b.revisesPr !== undefined) {
      if (deliver !== 'pr') {
        return reply.code(409).send({
          error: `revisesPr needs deliver: pr — this daemon resolved the launch to none (deliverDefault); send deliver: "pr"`,
        });
      }
      const revisedRepo = b.repoRef;
      if (revisedRepo === undefined) {
        // Unreachable past the schema refine; kept so the type narrows honestly.
        return reply.code(400).send({ error: 'revisesPr needs repoRef' });
      }
      const root = await repoRootOf(revisedRepo);
      if (root === undefined) {
        return reply.code(404).send({ error: `repoRef names an unknown repo: ${revisedRepo}` });
      }
      const resolved = await resolvePullRequest(root, b.revisesPr, revisedRepo);
      if (!resolved.ok) return reply.code(409).send({ error: resolved.error });
      // (crew#2001, codex r1) A chat job updates the pull request its chat delivered: the same number on a repository id
      // re-pointed since is another pull request, refused.
      if (ctx.revisesPrUrl !== undefined && resolved.pr.url.toLowerCase() !== ctx.revisesPrUrl.toLowerCase()) {
        return reply.code(409).send({ error: `pull request #${b.revisesPr} on ${revisedRepo} is now ${resolved.pr.url}, not ${ctx.revisesPrUrl}, which this chat delivered: it is not updated` });
      }
      revisesPr = { number: b.revisesPr, headRef: resolved.pr.headRef, url: resolved.pr.url };
      input.baseRef = revisesPr.headRef;
      input.revisesPr = revisesPr;
    }
    // Retry lineage (DES-UX-001 §8.3): `retryOf` must name an EXISTING run — recording lineage
    // to a run that never existed would be provenance pointing at nothing, so the launch fails
    // loudly (400, before anything is committed) rather than filing a dangling edge.
    if (b.retryOf !== undefined) {
      const known = await adapter.sessions();
      // A hidden chat run is as unknown to this reader as a run that never existed (the same 400).
      if (!known.includes(b.retryOf) || runHiddenFrom(req, b.retryOf)) {
        return reply.code(400).send({
          error: `retryOf names an unknown run: ${b.retryOf} — lineage must point at an existing run id`,
        });
      }
    }
    // (DES-CATALOG-002 §2.d piece 4, CS4) The source pick, checked at launch against the project's sources and their
    // "Agents can query" switches (the pick narrows the switches, never widens them), before anything is committed. A
    // retry or reshape that sends none keeps the earlier run's pick; a run without a pick reads what the switches allow.
    let sourcePick: string[] | null = null;
    // An inherited pick is checked like a sent one (the switches may have changed since the earlier run).
    let wantedPick: string[] | undefined;
    try {
      wantedPick = b.sources ?? (b.retryOf !== undefined ? (runtime.runSourcePicks?.get(b.retryOf) ?? undefined) : undefined);
    } catch (err) {
      // (crew#1442, coord on #1734) The earlier run's pick can't be read (its store entry is gone and the launch trail
      // was not read at boot): refused, never launched as if it had no pick.
      return reply.code(409).send({ code: 'sources_unavailable', error: `the earlier run's source pick could not be read: ${message(err)}` });
    }
    if (wantedPick !== undefined) {
      if (runtime.runSourcePicks === undefined || runtime.dataGate === undefined) {
        return reply.code(400).send({ code: 'sources_refused', error: 'this daemon cannot limit a run to picked sources' });
      }
      const checked = await checkSourcePick(b.projectId ?? null, wantedPick, runSourcesDeps(runtime.dataGate));
      if (!checked.ok) {
        return reply.code(400).send({
          code: 'sources_refused',
          error: `can't read ${checked.refused.map((r) => `${r.id} (${r.reason})`).join(', ')}`,
          refused: checked.refused,
        });
      }
      sourcePick = checked.ids;
    }
    // (DES-CATALOG-002 §2.d piece 2, CS4) The documents can be staged only where this daemon keeps them.
    if (b.documents !== undefined && b.documents.length > 0 && runtime.runDocumentsRoot === undefined) {
      return reply.code(400).send({ code: 'documents_refused', error: 'this daemon cannot stage documents for a run' });
    }
    // Ad-hoc campaign attach (wicked-studio#27): `campaignId` must name an EXISTING campaign,
    // checked BEFORE anything launches — an unknown id is a 404 with nothing committed, never a
    // run silently filed onto a surface that does not exist. An engine addon without the
    // campaign bindings is a 501 ("upgrade the engine"), the campaigns-surface doctrine. A
    // `groupLabel` needs no check: a label group is created by its first use.
    if (b.campaignId !== undefined) {
      try {
        if ((await adapter.campaignDetail(b.campaignId)) === null) {
          return reply.code(404).send({
            error: `campaignId names an unknown campaign: ${b.campaignId} — an ad-hoc run can only attach to an existing campaign (launch one via POST /campaigns, or use groupLabel for a create-on-first-use group)`,
          });
        }
      } catch (err) {
        if (err instanceof CampaignsUnsupportedError) {
          return reply.code(501).send({ error: message(err) });
        }
        throw err;
      }
    }
    // crew#627: a workflow run's intent may name its work only by issue ("fix #541"), and the
    // worker cannot read GitHub. The daemon reads each linked issue now and appends its text to the
    // problem, inside a marked block the deliver text takes back out. Workflow launches only: the
    // free-text planner turns sentences into units, so issue text there would become work units.
    // E7 (operator ruling 2026-11-05) + DES-RULE-CHECK-001 S1: the project's in-force steering rules are indexed in the
    // brief, in a marked block the deliver text takes back out (decisions/rules-brief.ts), so the review and QE seats can
    // judge the work against them. Every rule is matched against the job and named as applies / may apply / not
    // applicable, by id, severity and a one-liner, with the command a seat pulls each whole statement with (the estate
    // relay answers it from this same in-force set; agents pull, operator 2026-11-11). The steps are not known at launch (a run may be planned into catalog steps whose ids
    // are the planner's), so step scopes decide nothing here; the def's kinds only order the list. Governed launches
    // only (a named workflow or an explicit plan); best-effort: an unreadable store launches without it.
    const briefRules = async (workflow: string | null): Promise<void> => {
      try {
        // wicked-crew#1706: the registered checkout root lets the engine judge pack fit from the repo's manifests;
        // an unreadable registry leaves it unknown (the rule still matches, as before).
        const repoRoot = b.repoRef !== undefined ? await repoRootOf(b.repoRef).catch(() => undefined) : undefined;
        const read = await considerations.inForceFor(b.projectId ?? null);
        const def = workflow === null ? null : adapter.getWorkflow(workflow);
        const kinds = def === null ? null : def.phases.map((p) => String(p.kind ?? 'build'));
        const rules = read.source === 'unavailable' ? [] : read.rules;
        // (coord, E7 rerun) The job's repository: a rule that names it (its statement or its source doc) applies.
        const job = { workflow, steps: null, kinds, project: b.projectId ?? null, repo: b.repoRef ?? null,
          ...(repoRoot !== undefined ? { repoRoot } : {}),
        };
        const matches = await matchRulesForJob(rules, job, runtime.matchRules ?? CoreAdapter.ruleMatcher(), (m) => req.log.warn(m));
        const briefed = withRulesBrief(input.problem, rules, matches);
        input.problem = briefed.problem;
        if (matches.length > 0) {
          req.log.info(`[rules] ${input.sessionId}: ${briefed.listed} steering rule(s) to check, ${briefed.notApplicable} not applicable, in the brief`);
        }
      } catch (err) {
        req.log.warn(`[rules] the rules in force could not be read; launching without them: ${message(err)}`);
      }
    };
    let linkedIssues: LinkedIssue[] | undefined;
    let linkedAddresses: RunAddress[] | undefined;
    if (b.workflow !== undefined) {
      // A retry relaunches with the earlier run's whole problem (studio sends its `problem`), daemon
      // blocks included. They are dropped before anything is read, whatever the read answers, and
      // read again below: the intent is the text before the first linked-issues marker, never a
      // block an earlier launch appended (stripLinkedIssues).
      // (xreview r1) An inherited rules block goes first, so no rule id is read as a linked issue on a relaunch.
      const intent = stripLinkedIssues(stripRulesBrief(b.problem));
      input.problem = intent;
      // Best-effort by contract: reading issues never fails the launch it decorates. A resolver
      // fault (the repo list unreadable, say) launches the run on its intent alone and is logged.
      try {
        const root = b.repoRef !== undefined ? await repoRootOf(b.repoRef) : undefined;
        const linked = await readLinkedIssues(intent, root, b.repoRef, b.excludeLinkedIssues ?? [], b.projectId ?? null);
        if (linked.block !== null) input.problem = `${intent.trimEnd()}\n\n${linked.block}`;
        // crew#825: an all-excluded intent appends nothing but still answers what it left out.
        if (linked.issues.length > 0) linkedIssues = linked.issues;
        if (linked.addresses !== undefined && linked.addresses.length > 0) {
          linkedAddresses = linked.addresses;
          // crew#1352: known before the engine is called, so the deliver script's embedded fallback links them back.
          input.trackerRefs = linked.addresses.map((a) => ({ system: a.system, ref: a.ref, ...(a.asked !== undefined ? { asked: a.asked } : {}) }));
        }
      } catch (err) {
        req.log.warn(`linked-issue resolution failed; launching on the intent alone: ${message(err)}`);
      }
      // Run learnings: the approved learnings that apply to this repo/project ride in the brief, in a
      // marked block the deliver text takes back out (src/learnings/recall.ts). Workflow launches only,
      // for the linked-issues reason above; best-effort: an unreadable store launches without it.
      if (runtime.recallLearnings !== undefined && !NO_LEARNINGS_WORKFLOWS.has(b.workflow)) {
        try {
          const recalled = await runtime.recallLearnings(input.problem, b.repoRef ?? null, b.projectId ?? null);
          input.problem = recalled.problem;
          if (recalled.recalled > 0) req.log.info(`[learnings] ${input.sessionId}: ${recalled.recalled} approved learning(s) in the brief`);
        } catch (err) {
          req.log.warn(`[learnings] the memory store could not be read; launching without approved learnings: ${message(err)}`);
        }
      }
      if (!NO_LEARNINGS_WORKFLOWS.has(b.workflow)) await briefRules(b.workflow);
    } else if (b.plan !== undefined) {
      // (xreview r2 on S1) A launch with an explicit plan is governed like a named workflow (its steps are given, so
      // no prose planner reads the brief): its rules ride along too, an inherited block replaced.
      await briefRules(null);
    }
    // DES-RUNS-REVIEW-001 §3: a hand launch of the run review (`/workflow-review-recent-work`) is prepared like a
    // scheduled one: its snapshot written, repo-less, one seat, its review directory as the only write root.
    // DES-DEFAULT-EVALS-001 §7: a launch of `run-evals` (`/workflow-run-evals`) is prepared by the daemon, which runs
    // the evals in-process and writes the report copy its Tool step reads; it delivers nothing.
    if (b.workflow === RUN_EVALS_WORKFLOW) {
      try {
        // (crew#1375) A card launch scores what its card asks for: Evaluate rules the steering suite, and a card that takes
        // a project input (Evaluate rules, Analyze runs) the project the launch is filed in. A launch with no shape (a
        // schedule, `/workflow-run-evals`) scores every suite and project.
        await runEvalsPrepare(input, runEvalsScopeOf(shapeChecked?.shape.card ?? null, b.projectId ?? null));
      } catch (err) {
        return reply.code(409).send({ error: `the default evals could not be prepared: ${message(err)}` });
      }
    }
    const isReview = b.workflow !== undefined && reviewPrepared(b.workflow);
    if (isReview) {
      try {
        const projectScope = shapeChecked?.shape.card === 'retro' ? b.projectId : undefined;
        await (runtime.reviewLaunch as NonNullable<RuntimeDeps['reviewLaunch']>)(input, projectScope);
      } catch (err) {
        // (crew#1375) No seat that ran none of the reviewed work: the review-change refusal's shape, so a chat job's Start
        // offers reduced assurance.
        if (err instanceof NoIndependentReviewer) {
          return reply.code(409).send({ code: err.code, error: `the review could not be prepared: ${err.message}`, excluded: err.excluded, retryWith: { reducedAssurance: true } });
        }
        return reply.code(409).send({ error: `the review could not be prepared: ${message(err)}` });
      }
    }
    // (crew#1375) Every refusal from here to the engine call leaves a prepared review that never ran: it is recorded as
    // refused, so a retry under the same run id (a chat job's Go) prepares it again instead of being refused.
    const refuse = (code: number, body: { error: string; [k: string]: unknown }) => {
      if (isReview) runtime.reviewLaunchRefused?.(input.sessionId, body.error);
      return reply.code(code).send(body);
    };
    if (b.workflow !== undefined && postureFacts.preparationDropsDelivery(b.workflow)) {
      deliver = 'none';
      delete input.deliver;
    }
    // DES-CHAT-ARTIFACTS-001 §4.3 (A3): one live job per chat, work and artifact runs together. A work launch filed under
    // a chat whose proposal's document attempt has no outcome yet is refused, as Go is refused the other way round.
    if (b.chatId !== undefined && chatArtifactFlags.proposals) {
      const live = await chatProposals.liveJobOf(b.chatId).catch(() => null);
      if (live !== null) return refuse(409, { code: 'chat_busy', error: `This chat already has a job running (${live}). Wait, or stop that run.` });
    }
    // DES-CATALOG-002 §4.4 (codex r1): the effective resolution a shape was judged by is read again right before the
    // engine resolves the preset, so a preset saved during this launch's awaits refuses it rather than running a shape
    // the person did not see. (The engine has no snapshot binding; every chat-launched job is also held at its plan.)
    if (shapeChecked !== null) {
      try {
        const again = checkLaunchShape(shapeChecked.shape, shapeChecked.target, await servedFor(shapeReads, b.projectId));
        if (!again.ok || again.resolved.resolved.resolution !== shapeChecked.resolution) {
          return refuse(409, { code: 'catalog_changed', error: 'the catalog changed while this was starting; check the job again' });
        }
      } catch (err) {
        return refuse(409, { code: 'catalog_unavailable', error: message(err) });
      }
    }
    // (CS4) The pick is recorded before anything is staged and before the engine is called, so no unit of the run ever
    // runs without it (CS10's fence reads it) and a failed record leaves nothing behind. Fail closed: nothing launches.
    if (sourcePick !== null) {
      try {
        runtime.runSourcePicks!.set(input.sessionId, sourcePick);
      } catch (err) {
        return refuse(409, { code: 'sources_unavailable', error: `the source pick could not be recorded: ${message(err)}` });
      }
    }
    // (DES-CATALOG-002 §2.d piece 2, CS4) The documents: every token authorised again with the chat's own rules (this
    // chat, its project, the document's version now) and staged whole, read-only, in the run's own folder outside the
    // state home; a retry or reshape that sends none reuses the earlier run's staged folder (hash-checked). The folder
    // is a READ root only: the run can read its documents and never write there. The brief says where they are.
    let staged: (StagedDocuments & { published: boolean }) | null = null;
    // What to stage: the documents sent, or (a retry that sends none) the earlier run's tokens under the earlier run's
    // chat, authorised again now; never the earlier folder mounted as it is. `[]` = none, inherit nothing.
    let docTokens: { chatId: string; tokens: string[] } | null = null;
    if (b.documents !== undefined) {
      if (b.documents.length > 0 && b.chatId !== undefined) docTokens = { chatId: b.chatId, tokens: b.documents };
    } else if (b.retryOf !== undefined && runtime.runDocumentsRoot !== undefined) {
      const earlier = stagedTokensOf(b.retryOf, runtime.runDocumentsRoot);
      if (earlier === 'removed') {
        return refuse(409, { code: 'documents_unavailable', error: `the documents of run ${b.retryOf} were removed when it was archived; start the job again from its chat` });
      }
      if (earlier === 'unreadable') {
        return refuse(409, { code: 'documents_unavailable', error: `the documents of run ${b.retryOf} can't be read again; start the job again from its chat` });
      }
      if (earlier !== null) docTokens = earlier;
    }
    if (docTokens !== null && runtime.runDocumentsRoot !== undefined) {
      // The documents are the chat's: a run filed in another project never reads them.
      const chatProject = chatProposalsProjectOf(docTokens.chatId);
      const runProject = b.projectId !== undefined && b.projectId !== DEFAULT_PROJECT_ID ? b.projectId : null;
      if ((chatProject ?? null) !== runProject) {
        // A bare retry sends no projectId: it is filed Unfiled, so it is told where its documents belong (fail closed).
        return refuse(400, {
          code: 'documents_refused',
          error: chatProject !== null && runProject === null
            ? `the documents belong to project ${chatProject}: file this run there (send projectId)`
            : "the documents belong to the chat's project, and this run is filed in another",
        });
      }
      try {
        staged = await stageRunDocuments(input.sessionId, docTokens.chatId, docTokens.tokens, {
          authorize: (chatId, tokens) => chatProposals.authorizeDocuments(chatId, tokens),
          attachment: (chatId, id) => {
            // An attachment the store no longer has is "no longer attached", not a 500 (resolve throws for an unknown id).
            try {
              const hit = chatAttachments.resolve(chatId, [id])[0];
              return hit === undefined ? null : { name: hit.name, path: hit.path };
            } catch {
              return null;
            }
          },
          docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
          stateRoot: runtime.runDocumentsRoot,
        });
      } catch (err) {
        if (err instanceof DocumentsRefused) {
          return refuse(400, {
            code: 'documents_refused',
            error: `can't read ${err.refused.map((r) => `${r.token} (${r.reason})`).join(', ')}`,
            refused: err.refused,
          });
        }
        return refuse(409, { code: 'documents_unavailable', error: `the documents could not be staged: ${message(err)}` });
      }
    }
    if (staged !== null) {
      input.extraReadRoots = [...(input.extraReadRoots ?? []), staged.root];
      input.problem = `${input.problem.trimEnd()}\n\n${documentsClause(staged)}`;
    }
    let launched = false;
    try {
      const runId = await adapter.launchRun(input);
      launched = true;
      // crew#641/#642 (item 5): when a run is promoted from a chat, record how many seats
      // participated and whether the chat was grounded — so an intent authored by a single
      // ungrounded model is distinguishable from one that survived a disagreement.
      let chatSeatCount: number | undefined;
      let chatGrounded: boolean | undefined;
      // Both stay ABSENT unless the chat actually resolves: a closed or unknown chatId must read as
      // "provenance unavailable", not as "promoted from an ungrounded zero-seat chat". A valid chat
      // always has at least one warm seat (`crew-api-types` ChatOpenResponse), so 0 is not a value
      // `chat_seat_count` can honestly hold.
      if (b.chatId !== undefined) {
        // ASK-C1: a chat's seats are its eligible roster (no warm pool to ask the engine about).
        const promotedFrom: string[] | null = askPaths.get(b.chatId)?.eligible ?? null;
        const scope = chatScopes.engineOf(b.chatId);
        if (promotedFrom !== null && promotedFrom.length > 0 && scope !== undefined) {
          chatSeatCount = promotedFrom.length;
          chatGrounded = scope.codeGraphDb != null;
        }
      }
      // Who launched it — the engine's LaunchOptions carries no actor field
      // (checked, wicked-core-ts 0.6.0), so the crew-side trail is the system
      // of record for run provenance (task #88).
      // `run.launched` is the system of record for run provenance (the engine's LaunchOptions
      // carries no actor field — task #88). `recordRunLaunched` writes the trail entry AND stamps
      // the run-timing index with the SAME durable `ts` (home command-center run metrics): the live
      // `created_at` equals what a restart rehydrates from the trail — no 1s drift, and no fabricated
      // value (audit disabled → nothing stamped → `created_at` ABSENT, the honest answer for a run
      // with no durable launch record). `createServer` always builds a REAL trail, so this fires on
      // every production launch. The SHARED helper (Copilot #466) is why the recon/steering-author
      // launchers stamp identically instead of leaving their runs undated until a restart.
      recordRunLaunched(audit, runTimingIndex, actorOf(req), runId, {
        ...(b.workflow !== undefined ? { workflow: b.workflow } : {}),
        ...(b.repoRef !== undefined ? { repoRef: b.repoRef } : {}),
        ...(b.projectId !== undefined ? { projectId: b.projectId } : {}),
        // crew#393: the RESOLVED delivery decision, not just the caller's field — so the
        // trail says what the run will actually do, and whether the daemon decided it.
        deliver,
        ...(deliverDefaulted ? { deliverDefaulted: true } : {}),
        // program DES-POWER-MODE: the run's resolved switch, and whether the setting decided it.
        ...(input.power === true ? { power: true, ...(b.power === undefined ? { powerDefaulted: true } : {}) } : {}),
        // wicked-core#850: the caller's explicit assurance choice (the engine persists the contract
        // on the session; this records WHO waived it).
        ...(b.reducedAssurance !== undefined ? { reducedAssurance: b.reducedAssurance } : {}),
        // QE-IN-APP-WORKFLOWS: WHO skipped or forced QE acceptance, and why.
        ...(b.skipQeAcceptance !== undefined ? { skipQeAcceptance: b.skipQeAcceptance } : {}),
        ...(b.forceQeAcceptance === true ? { forceQeAcceptance: true } : {}),
        // CREW-UX-3: the trail is the durable record of lineage — the retry index (and a
        // restarted daemon's hydrate) reads it back from exactly this entry.
        ...(b.retryOf !== undefined ? { retryOf: b.retryOf } : {}),
        // DES-L9: the revised PR (number, head branch, URL) — the retry index (and a restarted
        // daemon's hydrate) reads it back from here so a stranded revision re-pushes to THAT PR.
        ...(revisesPr !== undefined ? { revisesPr, baseRef: revisesPr.headRef } : {}),
        ...(reviewChange !== undefined ? { reviewChange } : {}),
        // wicked-studio#27: the trail is likewise the durable record of the group attach —
        // the group index (and a restarted daemon's hydrate) reads it back from here.
        ...(b.campaignId !== undefined ? { campaignId: b.campaignId } : {}),
        ...(b.groupLabel !== undefined ? { groupLabel: b.groupLabel } : {}),
        // crew#619: the chat↔run link is durable so the retention maps can be rehydrated after a
        // daemon restart (rehydration reads `run.launched` entries and keeps non-terminal entries).
        ...(b.chatId !== undefined ? { chatId: b.chatId } : {}),
        // crew#641/#642 (item 5): chat promotion provenance — seat count and grounding at launch.
        ...(chatSeatCount !== undefined ? { chatSeatCount } : {}),
        ...(chatGrounded !== undefined ? { chatGrounded } : {}),
        // crew#632: launch surface and caller identity — human-readable provenance on the audit trail.
        ...(b.channel !== undefined ? { channel: b.channel } : {}),
        ...(b.actor !== undefined ? { actor: b.actor } : {}),
        // crew#627: which linked issues the daemon read into the problem, and which it could not.
        ...(linkedIssues !== undefined ? { linkedIssues } : {}),
        // crew#1352: the issues the run addresses, as its tracker set resolved them. The trail is the durable record for
        // the run's lifetime (the tracker-addresses store is a bounded cache, and its write may fail); the run-timing
        // index reads them back, live and after a restart.
        ...(linkedAddresses !== undefined ? { trackerAddresses: linkedAddresses } : {}),
        // crew#1442: the run's source pick, so a pick store that loses the run still narrows it (fail closed).
        ...(sourcePick !== null ? { sourcePick } : {}),
        // DES-CATALOG-002 §4.4: the shape it was launched as, what it was launched with, and the proposal behind it.
        ...(b.shape !== undefined ? { shape: launchShapeOf(b.shape) } : {}),
        ...(ctx.fromProposal !== undefined ? { fromProposal: ctx.fromProposal } : {}),
        // crew#372: what a compose launched with (its requirements, level and steps), the only source publish trusts.
        ...(ctx.target === 'compose' && ctx.compose !== undefined ? { compose: ctx.compose } : {}),
        envelope: {
          words: envelopeWords,
          ...(b.repoRef !== undefined ? { repoRef: b.repoRef } : {}),
          ...(b.projectId !== undefined ? { projectId: b.projectId } : {}),
          ...(b.clisJson !== undefined ? { clisJson: b.clisJson } : {}),
          ...(b.primary !== undefined ? { primary: b.primary } : {}),
          ...(input.humanConfirm !== undefined ? { humanConfirm: input.humanConfirm } : {}),
          deliver,
          ...(b.deliverGate !== undefined ? { deliverGate: b.deliverGate } : {}),
          ...(b.chatId !== undefined ? { chatId: b.chatId } : {}),
          ...(b.skipQeAcceptance !== undefined ? { skipQeAcceptance: b.skipQeAcceptance } : {}),
          ...(b.forceQeAcceptance === true ? { forceQeAcceptance: true } : {}),
          ...(b.reducedAssurance === true ? { reducedAssurance: true } : {}),
          ...(b.power !== undefined ? { power: b.power } : {}),
          ...(b.revisesPr !== undefined ? { revisesPr: b.revisesPr } : {}),
          ...(b.campaignId !== undefined ? { campaignId: b.campaignId } : {}),
          ...(b.groupLabel !== undefined ? { groupLabel: b.groupLabel } : {}),
          ...(revisesPr !== undefined ? { baseRef: revisesPr.headRef } : {}),
          ...(b.shape !== undefined ? { shape: launchShapeOf(b.shape) } : {}),
          ...(ctx.fromProposal !== undefined ? { fromProposal: ctx.fromProposal } : {}),
        } satisfies import('../core/types.js').LaunchEnvelope,
      });
      // Stamp the index live so the field is served without waiting for a daemon restart.
      if (chatSeatCount !== undefined && chatGrounded !== undefined) {
        runTimingIndex.setChatPromotion(runId, chatSeatCount, chatGrounded);
      }
      retryIndex.applyLaunchEntry(runId, { retryOf: b.retryOf, revisesPr });
      // (DES-PM-001 §3.2, §4) The issues this run addresses, as its tracker set resolved them: delivery links them
      // back, the deliver gate's actions are offered for them, and the projection draws the trail.
      if (linkedAddresses !== undefined && runtime.trackerAddresses !== undefined) {
        // Retried: a run that addresses issues but has no record of them would deliver and project as if it did not.
        for (let attempt = 1; ; attempt++) {
          try {
            await runtime.trackerAddresses.record(runId, linkedAddresses, { projectId: b.projectId ?? null, repoId: b.repoRef ?? null });
            runtime.trackerProjector?.changed();
            break;
          } catch (err) {
            if (attempt >= 3) {
              req.log.error(`[trackers] the issues run ${runId} addresses could not be recorded after ${attempt} attempts: ${message(err)}`);
              break;
            }
            await new Promise((r) => setTimeout(r, 200 * attempt));
          }
        }
      }
      if (b.campaignId !== undefined) groupIndex.set(runId, { campaignId: b.campaignId });
      else if (b.groupLabel !== undefined) groupIndex.set(runId, { label: b.groupLabel });
      if (b.projectId !== undefined) {
        // The engine attached the crew.run membership ATOMICALLY with the launch record
        // (DES-PROJECT-001 §2.2) — this is the post-commit half: tag future /ws frames and
        // emit the membership event (auto-attach at launch is an attach, §4).
        projects.index.set(runId, b.projectId);
        projects.bus?.emit(
          MEMBERSHIP_ATTACHED,
          // The AUTHENTICATED actor id, not a caller-supplied string — locked
          // decision #6 replaces spoofable actor strings on the event surface.
          { project_id: b.projectId, member: { kind: 'crew.run', ref: runId }, actor: actorOf(req).id },
          membershipAttachedKey(b.projectId, 'crew.run', runId, Date.now()),
        );
      }
      // crew#619: retain the chat transcript for the run's lifetime so Continue-in-Build prefill
      // is always reproducible even if the chat is idle-reclaimed before the run finishes.
      if (b.chatId !== undefined) runtime.linkChatRun?.(b.chatId, runId);
      // crew#755: a launch that named neither a workflow nor a plan runs the engine's free-text
      // planner (one unit, the brief verbatim). Say so in the answer, with how to get work done,
      // instead of letting it pass for a launch of real work.
      const freeText = input.workflow === undefined && input.plan === undefined ? { freeText: { notice: FREE_TEXT_NOTICE } } : {};
      // crew#874: the run uses the PUBLISHED generation; when the installed garden is not the one it
      // was built from, the launch answer says so (a recorded proof can disclose which garden ran).
      const skillsAhead = await runtime.skills?.installedAheadFinding({ fresh: true }) ?? null; // fresh: an upgrade just before Send counts (codex r1)
      const skillsWarning = skillsAhead === null ? {} : { skillsWarning: { kind: skillsAhead.kind, severity: skillsAhead.severity, message: skillsAhead.message } };
      // wicked-core#850: a full-assurance run on a one-CLI roster will wait at a gate for a seat that
      // can evaluate or judge it; the answer names the explicit opt-in to relaunch with.
      // (DES-STANDIN-001 §7.3) A stand-in-aware run asked its question before launching: no reduced-assurance offer.
      const notice = input.standInAware === true
        ? null
        : launchAssuranceNotice({ runId, reducedAssurance: b.reducedAssurance, coverage: readJudgeCoverage(engineRosterJson(input.clisJson), input.repoRef !== undefined, runtime.judgeCoverage ?? CoreAdapter.judgeCoverage) });
      const assuranceNotice = notice === null ? {} : { assuranceNotice: notice };
      // (program DES-POWER-MODE) Whether the run is in power mode, and why not when it was wanted.
      const power = { ...(input.power === true ? { power: true } : {}), ...(powerNotice !== null ? { powerNotice } : {}), ...(humanConfirmNotice !== null ? { humanConfirmNotice } : {}) };
      return reply.code(201).send({ runId, ...(linkedIssues !== undefined ? { linkedIssues } : {}), ...freeText, ...skillsWarning, ...assuranceNotice, ...(leftOut.length > 0 ? { leftOut } : {}), ...power });
    } catch (err) {
      if (!launched && staged?.published === true) freeStagedDocuments(input.sessionId, false);
      const msg = message(err);
      // (crew#1375, xreview r1) Only a launch the engine never took is a refused review: a failure after launchRun
      // resolved leaves the review running, so a retry under its run id can never clear a real review.
      if (isReview && !launched) runtime.reviewLaunchRefused?.(input.sessionId, msg);
      if (err instanceof MaintenanceDrainError) return reply.code(503).send(maintenanceDrainBody(err));
      // DES-TEAMING-002 T3: a plan on an engine without the plan approval gate is an "upgrade the
      // engine" 501 — never a free-text run launched in its place.
      if (err instanceof PlanLaunchUnsupportedError) {
        return reply.code(501).send({ error: msg });
      }
      // The engine's own intake refusal (wicked-core#411 `StateHomeConfigError`) is a configuration
      // error, not a malformed request: the same typed 409 the pre-check above answers, over a fresh
      // survey — the pre-check saw a clean state home (or an addon that could not classify), the
      // engine did not.
      if (isEngineStateHomeRefusal(msg)) {
        const stateHome = runtime.stateHome !== undefined ? await runtime.stateHome.refresh() : null;
        return reply
          .code(409)
          .send(
            stateHome !== null && stateHome.unregistered.length > 0
              ? stateHomeBlockerBody(stateHome)
              : {
                  error: msg,
                  code: STATE_HOME_BLOCKER_CODE,
                  stateHome: stateHome?.stateHome ?? null,
                  unregistered: [],
                  remedy: STATE_HOME_REMEDY,
                },
          );
      }
      // wicked-core#461 / crew#556: the engine's typed `NoEligibleSeat` intake refusal — the plan
      // needs a seat and every seat of the roster was benched by the launcher (signed out / quota /
      // not installed). A 409 with a typed body, not the 400 the generic arm below answered: the
      // request is well-formed and succeeds unchanged once a seat is signed in — the conflict is
      // with the roster's standing (the `state_home_unregistered` rule) — and not a 5xx: the engine
      // is healthy and said no, naming every seat and its cause.
      const noSeat = parseNoEligibleSeat(msg);
      if (noSeat !== null) {
        return reply.code(409).send(noEligibleSeatBody(msg, noSeat));
      }
      // An unknown/archived project is a state conflict on a real resource, not a malformed
      // request: 404/409 per the projects error mapping; anything else keeps the launch 400/409.
      if (b.projectId !== undefined && /project.*not registered/i.test(msg)) {
        return reply.code(404).send({ error: msg });
      }
      if (b.projectId !== undefined && /archived|'default'|synthesized/i.test(msg)) {
        return reply.code(409).send({ error: msg });
      }
      // crew#554 / wicked-core#468: the engine refused the launch AT INTAKE because the handed
      // skills snapshot lacks the run's BASE skill (`SkillsError::BaseSkillRefused` — the message
      // names the skill and "refused at intake"). Nothing was planned or persisted. A typed 422 so a
      // composer renders a clear card (skill, policy, remedy) instead of a generic launch 400.
      if (/\bbase skill\b.*\brefused at intake\b/is.test(msg)) {
        const posture = runtime.skills?.baseSkill() ?? null;
        // F-W1-102: the SAME remedy sentence the /health finding and `wicked-crew status` carry.
        const remedy = baseSkillRemedy(posture?.inCatalog ?? false);
        return reply.code(422).send({ code: 'base_skill_refused', error: msg, baseSkill: posture, remedy });
      }
      const busy = /busy|in flight|already/i.test(msg);
      return reply.code(busy ? 409 : 400).send({ error: msg });
    }
  };

  // Launch a run (replaces POST /sessions). `clisJson` defaults to the roster;
  // `sessionId` is minted if the client omits it.
  app.post(
    `${V}/runs`,
    {
      config: {
        manifest: {
          requestType: 'LaunchRunBody',
          responseType: 'LaunchRunResponse',
          // 404/409: unknown project / unknown campaignId (wicked-studio#27) /
          // archived-or-synthesized project + busy engine + the state-home blocker
          // (`state_home_unregistered`) + a roster with no eligible seat (`no_eligible_seat`,
          // wicked-core#461 — see the catch below); 400: zod reject or a retryOf naming no
          // existing run; 422: the base-skill intake refusal (`base_skill_refused`, crew#554);
          // 501: campaignId attach on an engine addon without the campaign bindings ("upgrade
          // the engine"); 403: `standIns`, `skipQeAcceptance` or `reducedAssurance` from an actor that is not a person; 409 `stand_in_choice` / `no_usable_helper`: the
          // stand-in question (DES-STANDIN-001 §4).
          statusCodes: [201, 400, 403, 404, 409, 422, 501, 503],
        },
      },
    },
    async (req, reply) => {
      const launch = () => launchRun(req.body, { actor: actorOf(req), log: req.log, standInChoice: true });
      const parsed = LaunchSchema.safeParse(req.body);
      const out = parsed.success && parsed.data.chatId !== undefined
        ? await chatProposals.admitChat(parsed.data.chatId, launch)
        : await launch();
      return reply.code(out.statusCode).send(out.payload);
    },
  );

  // (studio#1150) What a launch of this body would keep of its human gates — the SAME `launchPosture` decision
  // `POST /runs` hands the engine — with nothing launched, recorded or read beyond what that decision reads. A launch
  // form renders it (and sends the `power` it shows) instead of modelling crew's rules.
  const LaunchPreviewSchema = z.strictObject({
    power: z.boolean().optional(),
    repoRef: z.string().min(1).optional(),
    workflow: z.string().min(1).optional(),
    plan: PlanSchema.optional(),
    projectId: z.string().min(1).optional(),
    humanConfirm: z.string().min(1).optional(),
    deliver: z.enum(['pr', 'none']).optional(),
    deliverGate: z.enum(['human', 'auto']).optional(),
    domainScope: DomainScopeSchema.optional(),
  }).refine((b) => b.plan === undefined || b.workflow === undefined, {
    path: ['plan'],
    error: 'plan and workflow are mutually exclusive',
  }).refine((b) => b.deliverGate === undefined || b.deliver !== 'none', {
    path: ['deliverGate'],
    error: 'deliverGate has no meaning with deliver: "none" — there is no deliver phase to gate',
  }).refine((b) => b.domainScope === undefined || b.workflow === DOMAIN_EXTRACTION_WORKFLOW, {
    path: ['domainScope'],
    error: 'domainScope is the scope of a domain-extraction launch; this preview names another workflow',
  });
  /** (J6 K1) The scope card of a domain-extraction preview with a repository, or why there is none. */
  const domainScopeCard = async (repoRef: string, scope: { intent: string; phrases?: string[] | undefined }, signal?: AbortSignal): Promise<{ card: DomainScopeCard } | { error: string }> => {
    const repo = (await adapter.listRepos()).find((r) => r.id === repoRef);
    if (repo === undefined) return { error: `repository ${repoRef} is not registered` };
    // garden walks a missing folder as an empty tree, so a gone checkout would read as "nothing matched"
    const isDir = typeof repo.root_path === 'string' && repo.root_path !== '' && (await fsp.stat(repo.root_path).then((st) => st.isDirectory(), () => false));
    if (!isDir) return { error: `repository ${repoRef} has no checkout on this machine (its registered folder is missing)` };
    let db: string;
    try {
      db = codeGraphDb(repo);
    } catch (err) {
      return { error: message(err) };
    }
    return scopeCardFor({ root: repo.root_path, db, gardenRoot: gardenRootFor(process.env), scope, ...(signal !== undefined ? { signal } : {}) });
  };
  app.post(
    `${V}/runs/preview`,
    { config: { manifest: { requestType: 'LaunchPreviewBody', responseType: 'LaunchPreviewResponse', statusCodes: [200, 400] } } },
    async (req, reply) => {
      const parsed = LaunchPreviewSchema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      // (J6 M1, F6) A person who typed on (studio aborts the older ask) or left closes the request: its scope read, if
      // still waiting for a turn, never starts. Watched from here, so a close during the posture read is not missed.
      const gone = new AbortController();
      const onClose = (): void => { if (!reply.raw.writableFinished) gone.abort(); };
      reply.raw.once('close', onClose);
      try {
        const p = await launchPosture(parsed.data, postureFacts);
        const posture: LaunchPreviewPosture = {
          power: p.power,
          ...(p.humanConfirm !== undefined ? { humanConfirm: p.humanConfirm } : {}),
          deliver: p.deliver,
          autoDeliver: p.autoDeliver,
          ...(p.powerNotice !== null ? { powerNotice: p.powerNotice } : {}),
          ...(p.humanConfirmNotice !== null ? { humanConfirmNotice: p.humanConfirmNotice } : {}),
        };
        const scope = parsed.data.domainScope;
        if (scope === undefined) return { posture } satisfies LaunchPreviewResponse;
        // A connection already gone before this point never fires `close` again.
        if (reply.raw.destroyed) gone.abort();
        const card = parsed.data.repoRef === undefined
          ? { error: 'name the repository the model covers to see its scope' }
          : await domainScopeCard(parsed.data.repoRef, scope, gone.signal);
        return ('card' in card ? { posture, scopeCard: card.card } : { posture, scopeError: card.error }) satisfies LaunchPreviewResponse;
      } finally {
        reply.raw.off('close', onClose);
      }
    },
  );

  /**
   * (operator ruling 2026-11-06) Why a chat job can't run as a power run on this daemon now, else `null`: only a
   * workflow run on a repository whose workflow is a preset, on an engine with power mode (launchRun's own rule, which
   * would otherwise run it phased and only say so), with Power mode for new jobs on (chat starts follow the setting).
   */
  const chatJobPowerRefusal = async (p: import('../core/types.js').ArtifactProposal): Promise<string | null> => {
    const askPlan = 'press Start with Review plan on';
    if (p.launch !== 'run' && p.launch !== undefined) return `${p.what.label} can't run as a power run; ${askPlan}`;
    if (p.repoRefs?.[0] === undefined) return `a power run works on a repository, and this job names none; ${askPlan}`;
    if (!powerSupported()) return `this daemon's engine has no power mode; ${askPlan}`;
    // The operator ruling: chat starts follow the Power-mode default; with it off, a chat job reviews its plan.
    try {
      if (((await adapter.getSettings()).powerModeDefault ?? true) === false) return `Power mode for new jobs is off on this daemon; ${askPlan}`;
    } catch (err) {
      return `the Power-mode setting could not be read (${err instanceof Error ? err.message : String(err)}); press Start again`;
    }
    if (p.shape === undefined) return `this proposal has no shape to launch; ${askPlan}`;
    const projectId = p.filedIn.projectId;
    let served: Awaited<ReturnType<typeof servedFor>>;
    try {
      served = await servedFor(shapeReads, projectId ?? undefined);
    } catch (err) {
      return `${err instanceof Error ? err.message : String(err)}; press Start again`;
    }
    const resolved = resolveOption(p.shape.card, p.shape.option, served);
    if (resolved === null || resolved.workflow === null) return `${p.what.label} has no workflow to run; ${askPlan}`;
    const scoped = projectId !== null && projectId !== DEFAULT_PROJECT_ID ? projectId : undefined;
    if (!(await namesPreset(resolved.workflow, scoped))) return `${p.what.label} can't run as a power run (its workflow is not a preset); ${askPlan}`;
    if (await presetIsToolOnly(resolved.workflow, scoped)) return `its steps run as host tools, with no agent session to lead; ${askPlan}`;
    return null;
  };
  /**
   * (DES-CATALOG-002 §4.6) The `job` launcher: a chat job proposal's Go, one launcher per launch kind, each with the
   * identity derived from the proposal (`sessionId` = its run id, so a retry finds and adopts it), the chat filing, the
   * shape, and the plan held: a job launched from a chat stops at its first plan unless the person's Start chose a
   * power run (`power: true`, api-types 0.196.0), which is refused unless this daemon can run that job as one.
   */
  proposalLaunchers.register('job', {
    find: async (identity) => (await adapter.sessions()).includes(identity.runId),
    // crew#1779: read off the check's one run list, never one engine read per job.
    live: liveInRuns,
    launch: async (d) => {
      const p = d.resolution;
      if (p.shape === undefined || p.catalogRev === undefined) throw new Error('this proposal has no shape to launch');
      const ctx = { actor: d.actor, log: app.log };
      // Who the launch left off the job (`POST /runs` answers it as `leftOut`), for the started card to say.
      let leftOut: SeatLeftOut[] | undefined;
      const launchJob: typeof launchRun = async (...args) => {
        const out = await launchRun(...args);
        if (out.statusCode === 201) leftOut = (out.payload as { leftOut?: SeatLeftOut[] }).leftOut;
        return out;
      };
      const started = (): { leftOut?: SeatLeftOut[] } => (leftOut !== undefined ? { leftOut } : {});
      const projectId = p.filedIn.projectId;
      const words = (p.brief ?? p.words ?? '').trim();
      const served = await servedFor(shapeReads, projectId ?? undefined);
      const resolved = resolveOption(p.shape.card, p.shape.option, served);
      if (resolved === null) throw new Error(`${p.what.label} is no longer in the catalog`);
      const selfSeated = resolved.workflow !== null && SELF_SEATED.has(resolved.workflow);
      // The seats the person saw: the lead, and the roster narrowed to the proposal's keys (`jobLaunchRoster`).
      // crew#645 / crew#1593 (coord merge check): the card says WHICH seats, never that they are usable now. The same
      // bounded readiness wait a launch with no roster gets runs FIRST, so the standing serialized here (and the lead's
      // eligibility `launchRun` checks against it) is the seats' own fresh answer: a lead whose login expired is refused
      // by name, never launched on a stale snapshot. A seat added meanwhile still doesn't join (narrowed to the card).
      await rosterWithStanding.ready?.();
      // crew#1590: every seat on the card is named, so an opt-in seat the person picked is on the roster too.
      const helperGateSeats = p.helperGateSeats;
      if (p.rigorProfile !== undefined && (!addonSupportsRigorProfiles() || selfSeated || !supportsHelperGateChoice(resolved, served))) {
        throw new LaunchRefusal(409, { code: 'rigor_unavailable', error: 'This workflow does not offer a starting rigor choice.' });
      }
      if (helperGateSeats !== undefined && (!addonSupportsHelperGates() || selfSeated || !supportsHelperGateChoice(resolved, served))) {
        throw new LaunchRefusal(409, { code: 'helper_gate_unavailable', error: 'This workflow cannot use Helpers as gates.' });
      }
      const named = [...new Set([...(p.seats?.keys ?? []), ...helperGateSeats ?? []])];
      const proposal = p.seats === undefined ? p : { ...p, seats: { ...p.seats, keys: named } };
      const { clisJson } = jobLaunchRoster(launchRosterNaming(rosterWithStanding({ launch: true }), p.seats?.lead ?? undefined, named), proposal);
      const common = jobLaunchCommon(p, { runId: d.identity.runId, chatId: d.chatId }, {
        ...(clisJson !== undefined ? { clisJson } : {}),
        selfSeated,
      });
      // A power Start was checked before accepting; checked again here, so it never runs phased behind the person's back.
      if (d.power === true) {
        const why = await chatJobPowerRefusal(p);
        if (why !== null) throw new Error(why);
      }
      if (p.launch === 'run' || p.launch === undefined) {
        if (resolved.workflow === null) throw new Error(`${p.what.label} has no workflow to run`);
        // (J6 K1, coord R2 F1) A domain model job started from a chat maps what the person's words say it covers.
        let domainScope: { intent: string } | undefined;
        if (resolved.workflow === DOMAIN_EXTRACTION_WORKFLOW) {
          const s = domainScopeOfWords(words, 'say it in this chat, then press Start again');
          if ('refusal' in s) throw new Error(s.refusal);
          domainScope = s.scope;
        }
        const lines = inputLines(p);
        const requirementInput = p.inputs?.['requirements'];
        let mapEvidence: string | undefined;
        if (resolved.workflow === 'map-requirements' && requirementInput?.kind === 'requirements') {
          const repo = (await adapter.listRepos()).find((entry) => entry.id === p.repoRefs?.[0]);
          if (repo === undefined) throw new Error('Pick a repository to map');
          mapEvidence = await requirementsMapEvidence(adapter, repo, requirementInput.refs);
        }
        const out = await launchJob(
          {
            problem: [
              words === '' ? p.what.label : words,
              ...(lines.length > 0 ? [`Inputs:\n${lines.map((l) => `- ${l}`).join('\n')}`] : []),
              ...(mapEvidence !== undefined ? [mapEvidence] : []),
            ].join('\n\n'),
            workflow: resolved.workflow,
            ...(domainScope !== undefined ? { domainScope } : {}),
            ...(p.repoRefs?.[0] !== undefined ? { repoRef: p.repoRefs[0] } : {}),
            ...(projectId !== null && projectId !== DEFAULT_PROJECT_ID ? { projectId } : {}),
            ...common,
            // (CS4) The documents and the source pick, as tokens and names (never flattened into the brief's prose).
            ...jobInputsOfProposal(p, runtime.runSourcePicks !== undefined ? (runId) => heldSourcePick(runtime.runSourcePicks!, runId) : undefined),
            // A power run when the person's Start chose one (checked against this daemon just now); otherwise it
            // stops at its first plan, as every chat job did before (operator ruling 2026-11-06).
            // (A power launch overrides the plan hold; launchRun refuses rather than run it phased, `powerRequired`.)
            humanConfirm: 'before:1',
            power: d.power === true,
            channel: 'studio',
            // §2.5: a reshape's replacement keeps the held run's delivery and grouping.
            ...(p.relaunch?.deliver !== undefined ? { deliver: p.relaunch.deliver } : {}),
            ...(p.relaunch?.deliverGate !== undefined && p.relaunch.deliver !== 'none' ? { deliverGate: p.relaunch.deliverGate } : {}),
            ...(p.relaunch?.revisesPr !== undefined && p.relaunch.deliver === 'pr' && p.repoRefs?.[0] !== undefined ? { revisesPr: p.relaunch.revisesPr } : {}),
            // (crew#1840) A job asked to change a pull request this chat delivered updates it: no second PR.
            // (crew#2001) A press on "Open a new pull request instead" opens one.
            ...jobRevisionLaunch(p, resolved.resolved.delivers === 'pr'),
          },
          // (crew#1884) A person's Start asks the stand-in choice, as studio's Start on POST /runs does: a short roster
          // with no consent reopens the card with the stand_in question. A reshape does not ask: its Start rejects the
          // held plan first, so the question would come after the plan it replaces was gone.
          { ...ctx, fromProposal: d.pid, ...chatStartStandIns(p), ...(p.rigorProfile !== undefined ? { rigorProfile: p.rigorProfile } : {}), ...(helperGateSeats !== undefined ? { helperGateSeats } : {}), ...(d.power === true ? { powerRequired: true } : {}), ...(p.revisesPr !== undefined ? { revisesPrUrl: p.revisesPr.url } : {}) },
        );
        if (out.statusCode !== 201) throw jobRefusal(out.statusCode, out.payload);
        return started();
      }
      if (p.launch === 'compose') {
        const req = p.inputs?.['requirements'];
        if (projectId === null || req === undefined || req.kind !== 'requirements') throw new Error('Backlog needs a project and the requirements you pick');
        const out = await composeLaunch(adapter, launchJob, projectId, { requirements: req.refs, ...(words !== '' ? { instructions: words } : {}), shape: common['shape'] }, ctx, {
          fromProposal: d.pid,
          humanConfirm: 'before:1',
          common,
          // (crew#1884) The card draws the stand-in question; a reshape does not ask (as above).
          standIns: chatStartStandIns(p),
        });
        if (out.code !== 202) throw jobRefusal(out.code, out.body);
        return started();
      }
      if (p.launch === 'demo') {
        const v = (id: string): string | undefined => {
          const x = p.inputs?.[id];
          return x !== undefined && (x.kind === 'text' || x.kind === 'url') ? x.value : undefined;
        };
        // What to show is the person's own field, with the corrections carried (§4.6 rule 6).
        // What to show: the person's first words, their show field and the corrections, together (codex r3); its length
        // was checked before Start was offered (codex r4), never clipped here.
        const show = demoShowOf(p);
        const out = await demoLaunch(launchJob, projectId ?? DEFAULT_PROJECT_ID, { url: v('url') ?? '', audience: v('audience') ?? '', show, shape: common['shape'] }, ctx, {
          fromProposal: d.pid,
          common,
        }, demoDeps);
        if (out.code !== 201) throw jobRefusal(out.code, out.body);
        return started();
      }
      throw new Error(`a ${p.launch} job does not start from a chat`);
    },
  });

  // Run list (replaces GET /sessions). Actionable-first; reconciles the gate and elicitation caches
  // so that terminal-run entries are pruned even when their terminal CoreEvent was missed.
  app.get(
    `${V}/runs`,
    { config: { manifest: { responseType: '{ runs: SessionView[] }', statusCodes: [200, 400] } } },
    async (req, reply) => {
    // Read the same versioned, deep-frozen fold as sessionsDetail. Reconcile every run, then
    // copy only the rows being served. Partial adapters may expose only sessionsDetail.
    const views = typeof (adapter as Partial<CoreAdapter>).runViewsSnapshot === 'function'
      ? [...(await adapter.runViewsSnapshot()).views]
      : await adapter.sessionsDetail();
    gateCache.reconcile(views);
    elicitationCache.reconcile(views);
    // Archived runs are WRITTEN OFF (crew#265): excluded from the default view so finished
    // history doesn't drown live signal, returned in full with `?include=archived`. The caches
    // above reconcile over the COMPLETE set either way — a gate on an archived run must still
    // resolve, not leak.
    // Fastify parses a REPEATED query param as string[] — normalize so `?include=archived`
    // and `?include=archived&include=archived` behave identically (Copilot).
    const { include, limit, doc } = req.query as {
      include?: string | string[];
      limit?: string | string[];
      doc?: string | string[];
    };
    const includeArchived = (Array.isArray(include) ? include : [include]).includes('archived');
    // `?doc=<document id>` (wave 6, F-4R2-006): only the runs the interactive seams launched for
    // that document — the doc↔run binding as a direct read (the run DTO carries `document_id`).
    // A repeated `?doc` is an ambiguity, not a repetition — refused like a repeated `?limit`.
    if (Array.isArray(doc)) {
      return reply.code(400).send({ error: '`doc` may be given at most once' });
    }
    if (doc !== undefined && doc.trim() === '') {
      return reply.code(400).send({ error: '`doc` must name a document id' });
    }
    // `?limit=N` — the top N AFTER the actionable-first sort below, so a capped poll still sees
    // the runs that need a human before the terminal sediment. The default stays UNBOUNDED: the
    // param used to be read by nobody (silently ignored — the full payload regardless), so an
    // implicit cap would silently change results for un-migrated callers. A malformed value is
    // refused loudly instead of ignored (the FINDING-031 posture: ignoring a field runs a
    // different request than the caller sent) — and a repeated `?limit` is malformed too, since
    // two caps are an ambiguity, not an idempotent repetition like `include`.
    let cap: number | undefined;
    if (limit !== undefined) {
      // STRICT canonical decimal only (Copilot on #435): `Number(...)` also admits hex
      // (`0x10`), exponent (`2e3`), signed (`+1`), and whitespace-padded spellings — surprising
      // aliases a 400-on-malformed contract must refuse, not quietly honor. `0` is deliberately
      // VALID and answers the empty list — a real non-negative integer, not a malformation —
      // while non-canonical zeros (`00`, `01`) are refused with the rest.
      const canonical = !Array.isArray(limit) && /^(0|[1-9][0-9]*)$/.test(limit);
      if (!canonical) {
        return reply.code(400).send({
          error: `Invalid ?limit — expected one non-negative decimal integer, got ${JSON.stringify(limit)}`,
        });
      }
      cap = Number(limit);
    }
    const unarchived = includeArchived
      ? views
      : views.filter((v) => v.session.archived_at == null);
    const docFiltered =
      doc === undefined ? unarchived : unarchived.filter((v) => docRuns.documentOf(v.session.id) === doc.trim());
    // Owner-only plain-chat runs are left out of the served rows (the caches above reconciled over the whole set).
    const visible = docFiltered.filter((v) => !runHiddenFrom(req, v.session.id));
    const ordered = sortActionableFirst(visible);
    // decorateRun writes session fields and unit.reassign_refused. Own those shells per read,
    // keeping nested plan and unit data frozen. Never reuse a decorated response across requests.
    const served = (cap !== undefined ? ordered.slice(0, cap) : ordered).map((view) => ({
      ...view,
      session: { ...view.session },
      units: view.units.map((unit) => ({ ...unit })),
    }));
    await settleDeliveries(served);
    await backfillEndedAt(served);
    return { runs: served.map(decorateRun) };
  });

  // ── Run archival (crew#265) — write-off, not delete ────────────────────────
  const ArchiveSchema = z.strictObject({
    archived: z.boolean(),
    note: z.string().max(500).optional(),
  });
  app.post(`${V}/runs/:id/archive`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ArchiveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    try {
      const found = await adapter.archiveRun(id, parsed.data.archived, parsed.data.note);
      if (!found) return reply.code(404).send({ error: 'Run not found' });
      if (parsed.data.archived) freeStagedDocuments(id, true);
      announceShared({ type: 'sharedChanged', kind: 'run', run_id: id });
      return { runId: id, archived: parsed.data.archived };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      // The engine names a NON-terminal status ("run X is Executing — only a terminal run…"):
      // a state conflict on a real resource, not a bad request (write-off must never hide
      // live work). Anything else — including the old-addon guard — is a real 500.
      if (/only a terminal run/i.test(msg)) return reply.code(409).send({ error: msg });
      return reply.code(500).send({ error: msg });
    }
  });
  // ── Resolve an unresolved run (api-types 0.140.0) ─────────────────────────────
  // Unresolved work (`GET /system.unresolved[]`) is resolved, never hidden: archived WITH a reason,
  // or closed as superseded naming the run that replaced it (retry is `POST /runs {retryOf}`). A run
  // parked at a gate is stopped first (no worker is running), then archived; a run that is
  // executing is refused, so a resolve never ends live work. The note keeps the reason.
  const ResolveSchema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('archive'), reason: z.string().trim().min(1, 'a reason is required to archive').max(480) }),
    z.strictObject({ action: z.literal('superseded'), by: z.string().min(1), reason: z.string().trim().max(400).optional() }),
  ]);
  app.post(
    `${V}/runs/:id/resolve`,
    { config: { manifest: { requestType: 'ResolveRunRequest', responseType: 'ResolveRunResponse', statusCodes: [200, 400, 404, 409, 500] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = ResolveSchema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      const b = parsed.data;
      const note = b.action === 'archive' ? `resolved: ${b.reason}` : `superseded by ${b.by}${b.reason !== undefined && b.reason !== '' ? `: ${b.reason}` : ''}`;
      // Inside the run's decision lock (the gate path's): the status read, the stop and the archive
      // are one step, so a gate answered at the same moment can never be stopped by a resolve. The
      // status is read again inside the lock, right before the stop.
      const outcome = await decideExclusively(id, async (): Promise<{ code: number; body: unknown }> => {
        // The replacement is looked up first, so the run's own status is the last read before the stop.
        const byKnown = b.action === 'superseded' && b.by !== id ? (await adapter.runView(b.by)) !== undefined : true;
        const run = await adapter.runView(id);
        if (run === undefined) return { code: 404, body: { error: 'Run not found' } };
        if (b.action === 'superseded') {
          if (b.by === id) return { code: 400, body: { error: '`by` must name another run' } };
          if (!byKnown) return { code: 400, body: { error: `\`by\` names an unknown run: ${b.by}` } };
        }
        const status = run.session.status;
        if (status !== 'awaiting_human' && status !== 'failed' && status !== 'completed' && status !== 'cancelled') {
          return { code: 409, body: { error: `run ${id} is ${status}: a running job cannot be resolved; stop it first` } };
        }
        let cancelled = false;
        try {
          if (status === 'awaiting_human') {
            await adapter.cancelRun(id);
            cancelled = true;
          }
          const found = await adapter.archiveRun(id, true, note);
          if (!found) return { code: 404, body: { error: 'Run not found' } };
          freeStagedDocuments(id, true);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          return { code: /only a terminal run/i.test(msg) ? 409 : 500, body: { error: msg } };
        }
        audit.record('run.resolved', actorOf(req), { runId: id, detail: { action: b.action, note, cancelled, ...(b.action === 'superseded' ? { by: b.by } : {}) } });
        const out: ResolveRunResponse = { runId: id, action: b.action, archived: true, cancelled, note };
        return { code: 200, body: out };
      });
      return reply.code(outcome.code).send(outcome.body);
    },
  );

  // Bulk write-off for campaign backlogs — explicit ids only, never implicit age selection.
  const BulkArchiveSchema = z.strictObject({
    ids: z.array(z.string().min(1)).min(1).max(200),
    note: z.string().max(500).optional(),
  });
  app.post(`${V}/runs/archive`, async (req, reply) => {
    const parsed = BulkArchiveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    // Per-id outcomes rather than all-or-nothing: a batch of 45 with one live run in it
    // should archive 44 and NAME the refusal, not roll back the write-off.
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (const id of parsed.data.ids) {
      try {
        const found = await adapter.archiveRun(id, true, parsed.data.note);
        if (found) {
          freeStagedDocuments(id, true);
          announceShared({ type: 'sharedChanged', kind: 'run', run_id: id });
        }
        results.push(found ? { id, ok: true } : { id, ok: false, error: 'not found' });
      } catch (e: unknown) {
        results.push({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { results, archived: results.filter((r) => r.ok).length };
  });

  // One run's detail.
  app.get(
    `${V}/runs/:id`,
    { config: { manifest: { responseType: '{ run: SessionView }', statusCodes: [200, 404] } } },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    await settleDeliveries([run]);
    await backfillEndedAt([run]);
    const decorated = decorateRun(run);
    // Cost is derived here and only here: it replays the run's log, which the list route must not do per run.
    // A log that cannot be read leaves both fields absent (never a fabricated 0).
    let usage: RunUsageCost | null = null;
    if (typeof adapter.runEvents === 'function') {
      try {
        const events = await adapter.runEvents(id);
        if (events !== null && events !== undefined) usage = runUsageCost(run, events as unknown as LooseEvent[]);
      } catch { /* absent, not wrong */ }
    }
    if (usage === null) return { run: decorated };
    return { run: { ...decorated, session: { ...decorated.session, ...usage } } };
  });

  // Run learnings: what a run proposed to the approve queue (its end card, "3 learnings proposed · Review").
  // Proposals are attributed by provenance (`run_id`); a distil seat still reading the run says so.
  app.get(
    `${V}/runs/:id/learnings`,
    { config: { manifest: { responseType: 'RunLearningsResponse', statusCodes: [200, 404, 501, 502] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (runtime.runLearnings === undefined) return reply.code(501).send({ error: 'run learnings are not wired on this daemon' });
      if (!(await adapter.sessions()).includes(id)) return reply.code(404).send({ error: 'Run not found' });
      try {
        const body: RunLearningsResponse = await runtime.runLearnings.view(id);
        return body;
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
    },
  );

  // (program DES-LEARN §3.1) A steering-author run's DRAFTED rules, read before the person decides: the
  // same sources and the same normalization the landing uses, so the ids a person keeps are the ids
  // `POST /runs/:id/gate {keepRules}` names. `ready: false` until the propose step has run and its gate
  // is the run's open gate. Read-only.
  app.get(
    `${V}/governance/steering/author/:runId/draft`,
    { config: { manifest: { responseType: 'SteeringDraftResponse', statusCodes: [200, 404, 500, 503] } } },
    async (req, reply) => {
      const { runId } = req.params as { runId: string };
      const run = await adapter.runView(runId);
      if (!run) return reply.code(404).send({ error: 'Run not found' });
      if (!isSteeringAuthorRun(run)) return reply.code(404).send({ error: `run ${runId} is not a steering-author run`, code: 'not_steering_author' });
      const open = run.session.status === 'awaiting_human' ? await gateOfRecord(run, undefined) : null;
      // crew#2024: whether the run waits at its propose gate cannot be told now: 503, never `ready: false`.
      if (open !== null && isGateHistoryRefusal(open)) return reply.code(503).send(open.refusal.body);
      const prompt = open !== null && !('refusal' in open) ? open.prompt : undefined;
      const draft = await draftedSteeringRules(adapter, run, prompt);
      if (draft !== null && 'unreadable' in draft) return reply.code(500).send({ error: draft.unreadable });
      const waiting = open !== null && !('refusal' in open) && atProposeGate(run);
      const ready = draft !== null && waiting;
      // (crew#1982) The gate these drafts are answered at, as the record shows it: read BEFORE the drafts, so a gate that
      // re-opens in between names the older opening and an answer on it is refused, never landed on the new one. Only
      // the record's rows name it: an answer naming an ord the record cannot confirm is refused (gate_unknown), so an
      // engine without gate rows names none and its answers bind as before.
      const at = ready && open !== null && !('refusal' in open) && open.recorded === true ? open : null;
      return {
        runId,
        ready,
        rules: draft?.rules ?? [],
        ...(draft !== null ? { source: draft.source } : {}),
        ...(at?.ord !== undefined ? { gateOrd: at.ord } : {}),
        ...(at?.gateSeq !== undefined ? { gateSeq: at.gateSeq } : {}),
      } satisfies import('wicked-crew-api-types').SteeringDraftResponse;
    },
  );

  // ── Inventory claims (crew#721) — whether each enumerating step's list is complete ──
  // A step that lists things a later step acts on ends its reply with a `wicked-inventory` block
  // (wicked-garden core/refs/inventory-report.md). This reads them off every unit's captured
  // output, so a reviewer sees "partial: 9 of 10, issue #936 unread" without opening transcripts
  // (crew#648). `complete` is true only when at least one unit claimed an inventory, every claim is
  // `full` and every unit's output was readable; `readable: false` when the adapter keeps none.
  app.get(
    `${V}/runs/:id/inventory`,
    {
      config: {
        manifest: {
          responseType: 'RunInventoryResponse',
          statusCodes: [200, 404],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const run = await adapter.runView(id);
      if (!run) return reply.code(404).send({ error: 'Run not found' });
      if (typeof adapter.workOutput !== 'function') {
        return { runId: id, readable: false, complete: false, units: [], unreadUnits: [] } satisfies RunInventoryResponse;
      }
      const units: { ord: number; unitId: string; claims: InventoryClaim[] }[] = [];
      // A unit whose output could not be READ is not a unit that claimed nothing: it may hold the
      // partial claim, so it is listed and the run is never `complete` while any remain (codex r1).
      const unreadUnits: string[] = [];
      for (const u of [...run.units].sort((a, b) => a.ord - b.ord)) {
        let text: string | null;
        try {
          text = await adapter.workOutput(coreUnitId(id, u));
        } catch {
          unreadUnits.push(u.id);
          continue;
        }
        if (text === null) {
          // No output from a unit that has not run is expected; from one that finished, the
          // transcript is missing and may have held the claim (codex r3).
          if (u.status === 'done' || u.status === 'rejected') unreadUnits.push(u.id);
          continue;
        }
        const claims = parseInventoryClaims(text);
        if (claims.length > 0) units.push({ ord: u.ord, unitId: u.id, claims });
      }
      const all = units.flatMap((u) => u.claims);
      return {
        runId: id,
        readable: true,
        complete: inventoryComplete(all) && unreadUnits.length === 0,
        units,
        unreadUnits,
      } satisfies RunInventoryResponse;
    },
  );

  // ── Deliver text (crew#524 / F-3R2-014) — the PR title + body a run's delivery carries ──
  // `gh pr create --fill` gave wicked-studio#249 a mid-word title and an EMPTY body. The deliver
  // script now asks this route for the text composed from the PERSISTED RUN RECORD: the intent,
  // `Fixes #N`, the run link, every phase with its seat and gate outcome, the repo checks with
  // their exit codes, the evaluator verdict (`core/deliver-text.ts`). text/plain, FRAMED as line 1
  // title, line 2 blank, then the body — the same shape the script's embedded fallback has, so the
  // script parses exactly one thing. Read-only; the run's `deliver` unit is still running when it
  // asks, and is listed as `this PR`.
  const deliverTextOf = async (run: SessionView, id: string): Promise<string> => {
    const followUps = await evaluatorFollowUps(run);
    const reports = await seatReports(run);
    // crew#1192: the QE check the deliver gate reads, so a required QE that passed says so.
    const qeAcceptance = await qeAcceptanceCheckFor(run);
    // (DES-PM-001 §6 step 3) Each addressed issue links back in its tracker's own form.
    const trackerRefs = ((await runtime.trackerAddresses?.of(id).catch(() => [])) ?? []).map((a) => ({ system: a.system, ref: a.ref, ...(a.asked !== undefined ? { asked: a.asked } : {}) }));
    // The run's preset or workflow NAME, as the engine recorded it (seam X2).
    const text = composeDeliverText(
      factsFromRun(decorateRun(run), runUrlFor(configuredPublicOrigin(), id), {
        ...(trackerRefs.length > 0 ? { trackerRefs } : {}),
        workflowId: runIdentityOf(run).name,
        revisesPr: retryIndex.revisesPrFor(id) ?? null,
        ...(followUps !== undefined ? { followUps } : {}),
        ...(reports !== undefined ? { reports } : {}),
        qeAcceptance,
      }),
    );
    return framedDeliverText(text);
  };
  app.get(
    `${V}/runs/:id/deliver-text`,
    { config: { manifest: { statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const run = await adapter.runView(id);
      if (!run) return reply.code(404).send({ error: 'Run not found' });
      return reply.type('text/plain; charset=utf-8').send(await deliverTextOf(run, id));
    },
  );
  // (crew#1885) The same text for the run's OWN deliver script, in every auth mode. The script holds no operator
  // bearer, so under `auth: required` the route above answered it 401 and the PR went out with the launch-time text,
  // none of the run's assurance lines on it. Bearer-exempt (`auth.ts` UNIT_TOKEN_ROUTES): the body's key is the
  // credential, checked against the 0600 key file the run's deliver unit's script names while that unit can be running,
  // or a post-hoc delivery's running now, which answers the text composed for it (`core/deliver-grants.ts`,
  // `core/deliver-key.ts`). The key is on no command line (codex-check on crew#1946). No answer or log line carries it.
  // An unknown run and a wrong key get the same 403, so the route says nothing of which runs exist. `run` is the run id
  // as the script holds it, one percent-encoded path segment.
  const DeliverTextBody = z.strictObject({ run: z.string().min(1).max(1024), key: z.string().regex(/^[0-9a-fA-F]{64}$/) });
  app.post(
    `${V}/deliver/text`,
    { config: { manifest: { statusCodes: [200, 400, 403] } } },
    async (req, reply) => {
      const parsed = DeliverTextBody.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: "body must be { run: <the run id, percent-encoded>, key: <the deliver script's read key> }" });
      let id: string;
      try {
        id = decodeURIComponent(parsed.data.run);
      } catch {
        return reply.code(400).send({ error: 'run is not a percent-encoded run id' });
      }
      // A post-hoc delivery the daemon is running now: the text composed for it, with the QE check it was approved on.
      const posted = postHocDeliverText(id, parsed.data.key);
      if (posted !== null) return reply.type('text/plain; charset=utf-8').send(posted);
      const run = await adapter.runView(id);
      if (!run || !deliverTextAllowed(run.units, parsed.data.key, TERMINAL_RUN_STATUSES.has(run.session.status))) {
        return reply.code(403).send({ code: 'not_the_deliver_script', error: "only this run's own deliver script can read its delivery text here" });
      }
      return reply.type('text/plain; charset=utf-8').send(await deliverTextOf(run, id));
    },
  );

  // ── Post-hoc delivery (crew#393) — lift a stranded run's worktree into a PR ──
  // The recovery path for the run 83052f0b class: a COMPLETED repo-scoped run whose reviewable
  // work was never lifted (`delivery: 'stranded'` on the wire — including runs recorded long
  // before this route existed). Runs the SAME hardened script as the deliver phase (#293/#317:
  // commit, refuse the default branch, rebase — a conflict aborts LOUDLY with nothing pushed —
  // never force, push, `gh pr create`, success re-derived from a real PR URL) against the run's
  // existing worktree. Idempotent: a delivered run answers its recorded URL, never a second PR.
  // Failure is a loud 4xx/5xx carrying the script's own words — never a silent 200.
  const deliverInFlight = new Set<string>();
  // Per-REPO serialization for the worktree-admin-sensitive region (reprovision → deliver →
  // cleanup). deliverInFlight is per-RUN and stops the same run double-delivering, but two
  // DIFFERENT stranded runs in the same repo would both run `git worktree prune/add/remove`
  // against one `.git/worktrees` admin state and race. Chaining a promise per repo ref serializes
  // them; different repos still run in parallel. The tail entry is pruned so the map cannot grow.
  const repoDeliverChain = new Map<string, Promise<void>>();
  const withRepoDeliverLock = async <T>(repoRef: string, fn: () => Promise<T>): Promise<T> => {
    const prior = repoDeliverChain.get(repoRef) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    repoDeliverChain.set(repoRef, mine); // WE are now the tail
    await prior.catch(() => undefined); // wait our turn; a prior failure never blocks ours
    try {
      return await fn();
    } finally {
      release(); // unblock whoever chained after us
      // If nothing chained after us, drop the entry so idle repos leave no trace.
      if (repoDeliverChain.get(repoRef) === mine) repoDeliverChain.delete(repoRef);
    }
  };
  registerRedeliverRoutes(app, {
    adapter, index: deliveryIndex, audit, freeze: deliveryFreeze, actorOf, repoRootOf, withRepoDeliverLock,
    ghExec: runtime.redeliverGhExec, exec: runtime.redeliverExec, checkRunTree: runtime.checkRunTree,
    identityFor: async (ref) => deliverIdentityFor(await adapter.getSettings(), ref).login || undefined,
  });
  /** The last words of a failed deliver script — enough to name the refusal, bounded so a full
   *  git transcript never becomes an error body. */
  const deliverErrorTail = (output: string): string => {
    const trimmed = output.trim();
    return trimmed.length <= 2000 ? trimmed : `…${trimmed.slice(-2000)}`;
  };
  app.post(
    `${V}/runs/:id/deliver`,
    {
      config: {
        manifest: {
          responseType: 'DeliverRunResult',
          // 404: unknown run. 409: not completed / repo-less / worktree gone / already in
          // flight / the script's own loud refusal (conflict, nothing to deliver, gh failure).
          // 500: exit 0 with no verifiable PR URL, or the spawn itself failed.
          statusCodes: [200, 404, 409, 500],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      // Idempotency first: a recorded delivery answers the SAME URL — `gh pr create` is never
      // re-run on a delivered run, so a double-click (or a retry after a slow response) cannot
      // double-open. The index only ever holds real runs, so this needs no store round-trip.
      // N1: a run whose branch is already on a non-GitHub origin has nothing left to lift, and no
      // pull request can be opened from here — say so instead of pushing the branch again.
      const replayRecorded = () => {
        const existing = deliveryIndex.urlFor(id);
        if (existing !== undefined) {
          const recorded = deliveryIndex.assuranceFor(id);
          // crew#720: the run's final-codebase zip rides the replay too.
          const zip = runtime.codebaseArchives?.get(id);
          return { prUrl: existing, ...(recorded !== undefined ? { assurance: recorded } : {}), ...(zip !== undefined ? { codebase: zip } : {}) };
        }
        const pushedAlready = deliveryIndex.pushedFor(id);
        if (pushedAlready !== undefined) return reply.code(409).send({ error: pushedOnlyRefusal(id, pushedAlready) });
        return undefined;
      };
      const early = replayRecorded();
      if (early !== undefined) return early;
      const run = await adapter.runView(id);
      if (!run) return reply.code(404).send({ error: 'Run not found' });
      // (crew#2016) The script below runs outside the engine (no `unitDispatched`) and can rebase the run branch. While
      // the terminal frame's delivery read for this run is in flight the index is still empty, so the check above would
      // let the script move the branch under that read. So, on THIS view (the one every check below decides on, so a
      // run that turned terminal after an earlier read cannot slip past), wait for that read: the SAME shared promise,
      // bounded. A delivery it records is replayed and nothing is spawned; a read that does not land is a 409.
      if (deliveryResolver?.pending(run) === true) {
        const landed = await deliveryResolver.settle([run], runtime.deliverySettleMs);
        if (!landed || deliveryResolver.pending(run)) {
          return reply.code(409).send({
            error: `run ${id}'s delivery is still being recorded — retry in a moment`,
          });
        }
        const recorded = replayRecorded();
        if (recorded !== undefined) return recorded;
      }
      // Freeze deliveries (idea 15): nothing pushes while the switch is on.
      if (deliveryFreeze.state().frozen) return reply.code(409).send(frozenRefusal(deliveryFreeze.state()));
      // crew#418/#432: a run stranded by a recoverable deliver lift failure reads `failed` from the
      // engine but IS liftable post-hoc — normalize its status to `completed` so this route
      // accepts it, exactly as the run wire and the resume route see it.
      const conflictStrand = normalizeStranded(run);
      const s = run.session;
      if (s.status !== 'completed') {
        return reply.code(409).send({
          error: `run ${id} is ${s.status} — only a completed run can be delivered post-hoc`,
        });
      }
      if (s.repo_ref == null || typeof s.workdir !== 'string' || s.workdir === '') {
        return reply.code(409).send({
          error: `run ${id} is not repo-scoped — there is no worktree to lift into a PR`,
        });
      }
      // Capture the ref + workdir while the null-check narrowing is fresh — an intervening await
      // below invalidates property narrowing, so re-reading `s.repo_ref`/`s.workdir` later widens
      // back to `| null`.
      const repoRef: string = s.repo_ref;
      const initialWorkdir: string = s.workdir;
      // wicked-core#850 EX-03: a run whose contract requires QE acceptance is lifted only on a PASS
      // attributed to it — checked BEFORE anything is spawned, so a refusal pushes nothing.
      const qeAcceptance = await qeAcceptanceCheckFor(run, 'post_hoc');
      if (qeAcceptance !== null && !qeAcceptance.satisfied) {
        return reply.code(409).send(qeAcceptanceRefusal(id, qeAcceptance, aggregateReceipt(run, null), 'post_hoc'));
      }
      // One delivery per run at a time: the script pushes and opens a PR, so two concurrent
      // spawns could race gh into two PRs — the exact double-open idempotency forbids. The guard
      // wraps the reprovision too, so a reaped run's `wicked/<id>` branch is only ever checked out
      // by one throwaway worktree at a time.
      if (deliverInFlight.has(id)) {
        return reply.code(409).send({
          error: `a delivery for run ${id} is already in progress — wait for it to finish`,
        });
      }
      deliverInFlight.add(id);
      // crew#762: the attempt is the durable fact "delivery was requested" — recorded BEFORE the
      // script runs, so a lift that then fails still reads requested after a reload or restart.
      audit.record(DELIVER_REQUESTED_ACTION, actorOf(req), { runId: id, detail: { via: 'post-hoc' } });
      deliveryIndex.markRequested(id);
      // The worktree the script runs in. Usually the run's own; but the engine REAPS a
      // failed-deliver run's worktree once its work is committed (crew#418/#432) — the work then lives
      // on the `wicked/<id>` branch. For such a strand, stand a throwaway worktree back up from
      // that branch and lift THAT; the branch (the record) is untouched. `cleanupWorktree` tears
      // the throwaway down after the lift.
      let result: DeliverScriptResult | undefined;
      let codebase: CodebaseArchive | undefined;
      let worktreeGone = false;
      // CS11 (cs11-b review P1): the delivered HEAD of the run branch, captured INSIDE the per-repo
      // deliver lock below — before the lock is released and `deliverInFlight` cleared — so no
      // concurrent delivery can move `wicked/<id>` between the push and the read. `undefined` records
      // the delivery without a commit (the review-change join then keeps the run, fail-closed).
      let deliveredCommit: string | undefined;
      // DES-L9: a stranded REVISION re-pushes onto its PR's branch (re-checked OPEN via the same
      // resolver), never a new PR; a PR that closed meanwhile is a named 409.
      let revisionRefused: string | undefined;
      try {
        // The worktree admin (reprovision), the deliver spawn, AND the throwaway teardown all run
        // under the per-repo lock, so a second stranded run in this repo cannot touch
        // `.git/worktrees` until this one has stood its worktree up, lifted, and torn it back
        // down. `cw` is a LOCAL torn down in the lock body's own finally — nothing captured-mutated
        // crosses the closure boundary.
        await withRepoDeliverLock(repoRef, async () => {
          let workdir = initialWorkdir;
          let cw: (() => Promise<void>) | null = null;
          try {
            if (!worktreeExists(workdir)) {
              const root = conflictStrand ? await repoRootOf(repoRef) : undefined;
              const reprov = root !== undefined ? await reprovisionWorktree(root, id) : null;
              if (reprov === null) {
                worktreeGone = true;
                return;
              }
              workdir = reprov.workdir;
              cw = reprov.cleanup;
            }
            // crew#524: the post-hoc lift composes its PR text from the run record it already
            // holds (the fallback), and names this daemon so the script can re-ask at delivery.
            const origin = boundOrigin(app.server.address());
            const workflowName = runIdentityOf(run).name;
            const revising = retryIndex.revisesPrFor(id);
            let revisesPr: { number: number; headRef: string; url: string } | null = null;
            if (revising !== undefined) {
              const revisedRoot = await repoRootOf(repoRef);
              const again =
                revisedRoot === undefined
                  ? ({ ok: false, error: `repo ${repoRef} is no longer registered — cannot re-check pull request #${revising.number}` } as const)
                  : await resolvePullRequest(revisedRoot, revising.number, repoRef);
              if (!again.ok) {
                revisionRefused = again.error;
                return;
              }
              revisesPr = { number: revising.number, headRef: again.pr.headRef, url: again.pr.url };
            }
            const followUps = await evaluatorFollowUps(run);
            const reports = await seatReports(run);
            // (DES-PM-001 §6 step 3) The post-hoc PR links back in each tracker's own form, as the deliver phase's does.
            const trackerRefs = ((await runtime.trackerAddresses?.of(id).catch(() => [])) ?? []).map((a) => ({ system: a.system, ref: a.ref, ...(a.asked !== undefined ? { asked: a.asked } : {}) }));
            const postHocOrigin = await readDeliverOriginUrl(workdir);
            const postHocHosts = await declaredForgeHosts();
            result = await deliverExec(workdir, s.problem ?? undefined, {
              runId: id,
              apiOrigin: origin,
              facts: factsFromRun(run, runUrlFor(configuredPublicOrigin(), id), {
                ...(trackerRefs.length > 0 ? { trackerRefs } : {}),
                workflowId: workflowName,
                revisesPr: revisesPr === null ? null : { number: revisesPr.number, url: revisesPr.url },
                ...(followUps !== undefined ? { followUps } : {}),
                ...(reports !== undefined ? { reports } : {}),
                qeAcceptance,
              }),
              revisesPr,
              // R1 (Copilot on crew#736): the post-hoc delivery binds `gh pr create --repo` to the
              // origin's GitHub repository too, read now from the worktree (it shares its repo's
              // remotes), so the PR opens where origin points rather than where gh's default does.
              originUrl: postHocOrigin,
              // crew#2011: the declared forge hosts, so the origin routes to the same adapter as at launch.
              forgeHosts: postHocHosts,
              // crew#2105: the Azure DevOps connection whose credential the push uses first, as at launch.
              adoConnection: await adoConnectionFor(postHocOrigin, postHocHosts),
            });
            // crew#720: the final-codebase zip, taken while this checkout (perhaps a throwaway)
            // still exists — whatever the script's verdict.
            const archives = runtime.codebaseArchives;
            if (archives !== undefined) {
              try {
                codebase = (await archives.archive(id, { workdir, repoRoot: (await repoRootOf(repoRef)) ?? null }, 'deliver')) ?? undefined;
              } catch {
                // Best-effort: the archive store logs its own failures; a lookup that threw leaves none.
              }
            }
            // CS11 (cs11-b review P1): read the delivered HEAD of the run branch HERE — still under the
            // per-repo deliver lock, right after the script's verdict, before the lock releases and
            // `deliverInFlight` is cleared. The branch lives in the repo root (not this possibly-
            // throwaway worktree), so a `repoRootOf` read is correct even after `cw` is torn down; the
            // point is the LOCK, which keeps `wicked/<id>` from moving between the push and this read.
            if (result !== undefined && result.status === 0) {
              const deliveredRoot = await repoRootOf(repoRef).catch(() => undefined);
              if (deliveredRoot !== undefined) {
                deliveredCommit = (await readDeliveredCommit(deliveredRoot, s.run_branch ?? `wicked/${id}`)) ?? undefined;
              }
            }
          } finally {
            if (cw !== null) await cw(); // tear the throwaway down whether the lift succeeded or threw
          }
        });
      } catch (err) {
        return reply.code(500).send({ error: `deliver script could not run: ${message(err)}` });
      } finally {
        deliverInFlight.delete(id);
      }
      if (worktreeGone) {
        return reply.code(409).send({
          error: `run ${id}'s worktree is gone (${s.workdir}) — nothing left to deliver`,
        });
      }
      if (revisionRefused !== undefined) {
        return reply.code(409).send({ error: revisionRefused });
      }
      if (result === undefined) {
        // Unreachable: the lock body assigns `result` on every path that is not `worktreeGone`.
        return reply.code(500).send({ error: `deliver for run ${id} produced no result` });
      }
      if (result.spawnFailure === true) {
        // The script never reached its own verdict (spawn failure, timeout kill) — an infra
        // fault, not a refusal: 500 so the caller knows a retry is reasonable.
        return reply.code(500).send({
          error: `deliver script could not run to completion: ${deliverErrorTail(result.output)}`,
        });
      }
      if (result.status !== 0) {
        // The script's own words (crew#317's rule: never silent, never masked) — it names
        // exactly what it refused (rebase conflict, nothing to deliver, gh's error) and
        // guarantees nothing was pushed on the refusing paths.
        return reply.code(409).send({
          error: `deliver failed (exit ${result.status}): ${deliverErrorTail(result.output)}`,
          // crew#720: the final-codebase zip is there whatever the verdict.
          ...(codebase !== undefined ? { codebase } : {}),
        });
      }
      // The SAME parser the in-run record uses: the script's push-only verdict outranks a URL a
      // remote hook echoed earlier in the transcript (Copilot on crew#734).
      const record = deliveryRecordFrom(result.output);
      const url = record !== null && 'url' in record ? record.url : null;
      const pushedOnly = record !== null && 'pushed' in record ? record.pushed : null;
      // A post-hoc push also needs its delivered head for later reviews' ancestry checks. CS11
      // (cs11-b review P1): use the SHA captured inside the delivery lock above — not a fresh read
      // here, after the lock released and `deliverInFlight` was cleared, where a concurrent delivery
      // could have moved the branch. No delivery to record (`record === null`) attaches no commit.
      const commit = record === null ? undefined : deliveredCommit;
      // wicked-core#850 EX-04: no engine lift re-verified what this pushed — the run record says so,
      // with the trees the script named (the PR body carries the same label). Built before the
      // outcome branches, so a push-only delivery records it too (codex r1).
      const assurance = postHocDeliveryAssurance(run, unverifiedTreesFrom(result.output), qeAcceptance);
      if (pushedOnly !== null) {
        // N1: the script pushed the branch and gh could resolve no GitHub repository for the
        // origin. That IS a delivery — record it, so the run reads `delivery: 'pushed'` — but there
        // is no PR URL to answer with, so the reply says what happened instead of a 200 `prUrl`.
        audit.record('run.delivered', actorOf(req), { runId: id, detail: { pushed: pushedOnly, via: 'post-hoc', assurance, ...(commit !== undefined ? { commit } : {}) } });
        deliveryIndex.setPushed(id, pushedOnly, assurance, commit);
        return reply.code(409).send({ error: pushedOnlyRefusal(id, pushedOnly) });
      }
      if (url === null) {
        // Exit 0 with no URL should be unreachable (the script re-derives its own success),
        // but a delivery nothing can be pointed at is never recorded (crew#317).
        return reply.code(500).send({
          error: 'deliver script exited 0 but produced no PR URL — refusing to record a delivery nothing can be pointed at',
        });
      }
      // The durable record first, then the read-side index — the same write order as the
      // deliver-phase resolution in server.ts, so the index can only LAG a crash, never lead it.
      audit.record('run.delivered', actorOf(req), { runId: id, detail: { url, via: 'post-hoc', assurance, ...(commit !== undefined ? { commit } : {}), ...(codebase !== undefined ? { codebase } : {}) } });
      deliveryIndex.set(id, url, assurance, commit);
      return { prUrl: url, assurance, ...(codebase !== undefined ? { codebase } : {}) };
    },
  );

  // Durable pre-gate guidance (DES-UX-002 §7.2 — spec'd there as CREW-UX-4, implemented as
  // CREW-UX-7 because crew#308 already spent that id; see guidance-index.ts). Upserts the ONE
  // operator note on the run; the empty string clears it. The durable record is the
  // `guidance.set` audit entry (actor + full text); the index is the read-side layer the run
  // DTOs echo it from.
  //
  // GOVERNANCE ISOLATION (deliberate): the governance gate does NOT read this field — the
  // engine's `LaunchOptions` never sees it, and no gate evaluation consults it. It is
  // operator-visible context only; the amend text at gate decision (`POST /runs/:id/gate`)
  // stays the ONE injection point. The studio pre-populates its steer textarea from this note,
  // and injection still happens only through the governed amend.
  app.put(
    `${V}/runs/:id/guidance`,
    {
      config: {
        manifest: {
          requestType: 'SetGuidanceBody',
          responseType: 'SetGuidanceResult',
          statusCodes: [200, 400, 404],
        },
      },
    },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = GuidanceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    const { text } = parsed.data;
    if (Buffer.byteLength(text, 'utf8') > GUIDANCE_MAX_BYTES) {
      return reply.code(400).send({
        error: `guidance exceeds the ${GUIDANCE_MAX_BYTES}-byte cap — a note this size belongs in the problem statement or a linked doc`,
      });
    }
    const known = await adapter.sessions();
    if (!known.includes(id)) return reply.code(404).send({ error: 'Run not found' });
    // The trail is the durable record (CREW-UX-3 posture): a restarted daemon's
    // GuidanceIndex.hydrate reads the note back from exactly this entry.
    audit.record('guidance.set', actorOf(req), { runId: id, detail: { text } });
    guidanceIndex.set(id, text);
    return { runId: id, guidance: text };
  });

  // ── Chat sessions (crew#165): warm ACP seat pool + group fan-out (core#134) ──
  // A chat is NOT a run: no council, no gates, no units. Seats warm on open;
  // messages fan out to warm seats; replies stream on /ws as chatDelta/chatReply.
  //
  // A chat is SCOPED (crew#502, F-067): its seats run in a private scratch root — never a repo,
  // never the daemon's cwd — with the scoped repos as read roots and, where a graph binds, the
  // READ-ONLY estate MCP over it (the grounding governed runs get). The scope is resolved and
  // validated BEFORE any seat warms, stated to the seats in the scratch root's AGENTS.md /
  // CLAUDE.md, and returned as `scope` (see `chat-scope.ts`).
  // crew#1020: open and refresh use the same registry, graph, liveness and checkout dependencies.
  const resolveScope = (request: ChatScopeRequest, req: FastifyRequest) => resolveChatScope(request, {
    ...chatScopeDeps(adapter),
    scratchBase: chatScopes.base,
    log: (m) => req.log.warn(m),
    ...(runtime.entityCount !== undefined ? { entityCount: runtime.entityCount } : {}),
    ...(runtime.freshenCheckout !== undefined ? { freshen: runtime.freshenCheckout } : {}),
  });

  /** (DES-CATALOG-002 §4.6) Chats whose client renders job proposals (`accepts: ['job']`), by its newest declaration. */
  const chatAccepts = new Map<string, boolean>();
  /** (crew-0182) Chats whose client draws onboard cards (`accepts: ['onboard']`), by its newest declaration. */
  const chatAcceptsOnboard = new Map<string, boolean>();
  /** (studio#1140 (a)) Chats whose client draws cut cards (`accepts: ['cut']`), by its newest declaration. */
  const chatAcceptsCut = new Map<string, boolean>();
  /** (crew-0182) What a chat seat is told exists here: every project with its repositories, every registered repository. */
  const readDaemonGrounding = async (chatId: string, accepts: ReadonlyArray<'job' | 'onboard' | 'cut'> | undefined): Promise<DaemonGrounding | undefined> => {
    try {
      // A read that fails names nothing (never "none yet"): the whole section is left out.
      const [projectRows, repoRows] = await Promise.all([adapter.projectList(), adapter.listRepos()]);
      const nameOf = new Map(repoRows.map((r) => [r.id, r.name] as const));
      const live = projectRows.filter((p) => p.id !== DEFAULT_PROJECT_ID && p.status !== 'archived');
      // Members are read for the projects the statement shows (daemonGroundingLines' cap); the rest are counted.
      const projectsOut = await Promise.all(live.map(async (p, i) => ({
        id: p.id,
        name: p.name,
        repos: i >= 40 ? [] : (await adapter.projectMembers(p.id)).filter((m) => m.member_kind === 'crew.repo').map((m) => nameOf.get(m.member_ref) ?? m.member_ref),
      })));
      const onboard = chatArtifactFlags.onboard === true && (accepts !== undefined ? accepts.includes('onboard') : chatAcceptsOnboard.get(chatId) === true);
      const text = (v: unknown, or: string): string => (typeof v === 'string' && v !== '' ? v : or);
      // A registered origin carrying a token is never handed to a seat (crew-0182 review).
      return { projects: projectsOut, repos: repoRows.map((r) => ({ id: r.id, name: text(r.name, r.id), ...(typeof r.git_url === 'string' ? { gitUrl: withoutCredentials(r.git_url) } : {}) })), onboard };
    } catch {
      return undefined;
    }
  };
  /** A seed as the person route's body (one spelling, so its request digest is the same on every retry). */
  const seedBody = (
    seed: { card: string; option?: string | null | undefined; depth?: 'quick' | 'standard' | 'deep' | null | undefined; words?: string | undefined; source: 'pick' | 'command' },
    requestId: string,
  ): import('../core/types.js').PersonProposalBody => ({
    card: seed.card,
    ...(seed.option !== undefined ? { option: seed.option } : {}),
    ...(seed.depth !== undefined ? { depth: seed.depth } : {}),
    ...(seed.words !== undefined ? { words: seed.words } : {}),
    source: seed.source,
    requestId,
  });
  /** The seeded chat's person-made proposal (`POST /chats {seed}`), made or found by its request id. */
  const seedProposal = async (
    chatId: string,
    seed: { card: string; option?: string | null | undefined; depth?: 'quick' | 'standard' | 'deep' | null | undefined; words?: string | undefined; source: 'pick' | 'command' },
    requestId: string,
    actor: import('../core/types.js').Actor,
  ): Promise<{ view: import('../core/types.js').ChatProposalView } | { refused: { code: string; error: string } }> => {
    const instance = chatHistory?.stateOf(chatId)?.instance ?? null;
    // The chat is live and may have no turn yet (a new chat's seed always has none): its proposal starts the transcript.
    chatTranscripts?.start(chatId);
    const out = await chatProposals.propose(chatId, seedBody(seed, requestId), actor, instance);
    if (out.code >= 300) {
      const b = out.body as { code?: unknown; error?: unknown };
      app.log.warn(`[proposals] chat ${chatId}: its seed proposal was refused (${String(b.code ?? out.code)})`);
      return { refused: { code: typeof b.code === 'string' ? b.code : 'seed_refused', error: typeof b.error === 'string' ? b.error : 'the seed proposal was refused' } };
    }
    return { view: (out.body as { view: import('../core/types.js').ChatProposalView }).view };
  };
  /** A seed's card, checked before a chat is opened for it (a hidden card only by its alias). `null` = it resolves. */
  const seedCardRefusal = async (card: string, projectId?: string): Promise<string | null> => {
    if (card.startsWith('/')) return parseCommand(card) === null ? `no job has the command ${card.slice(0, 80)}` : null;
    let c = CATALOG_V2_CARDS.find((x) => x.id === card);
    if (c === undefined) {
      try {
        c = jobCard(card, await servedFor(shapeReads, projectId));
      } catch {
        return 'The saved workflow catalog could not be read. Nothing was opened.';
      }
    }
    if (c === undefined) return `there is no job called “${card.slice(0, 80)}”`;
    return c.hidden === true ? `${c.title} is reached only by its own command` : null;
  };
  app.post(
    `${V}/chats`,
    {
      config: {
        manifest: {
          requestType: 'ChatOpenBody',
          responseType: 'ChatOpenResponse',
          // 200: a seeded retry answers the chat its request already opened (api-types 0.192.0).
          statusCodes: [200, 201, 400, 403, 404, 409, 410, 500, 501],
        },
      },
    },
    async (req, reply) => {
      const parsed = ChatOpenSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      }
      const b = parsed.data;
      // DES-CATALOG-002 §4.6: a seeded open is a person's, refused before a chat exists or a seat warms; its chat id
      // derives from (the person, the request), so a retry after a lost response lands on the same chat and proposal.
      let seedActor: import('../core/types.js').Actor | null = null;
      let seedChatId: string | undefined;
      if (b.seed !== undefined) {
        if (!chatJobProposalsOn) return reply.code(400).send({ error: 'this daemon does not take job proposals from a chat' });
        if (chatHistory === null) return reply.code(501).send({ error: 'this daemon keeps no chat history for a seeded request' });
        seedActor = actorOf(req);
        if (!isHumanOperator(seedActor)) {
          audit.record('chat.proposal.refused', seedActor, { detail: { reason: 'not_a_person', what: 'seed' } });
          return reply.code(403).send({ code: 'proposal_refused', error: `only a person starts a chat with a job (you are ${seedActor.kind}/${seedActor.trust}). Nothing was opened.` });
        }
        const bad = await seedCardRefusal(b.seed.card, b.projectId);
        if (bad !== null) return reply.code(400).send({ code: 'card_unknown', error: bad });
        seedChatId = proposalRunId(`seed\u0000${seedActor.id}\u0000${b.requestId!}`);
        const record = seedRequests!.get(seedChatId);
        if (record !== null) {
          const id = chatHistory.idOfInstance(seedChatId, record.instance);
          if (id === null) return reply.code(410).send({ code: 'chat_gone', error: 'the chat this request opened was deleted' });
          if (record.digest !== requestDigest(seedBody(b.seed, b.requestId!))) {
            return reply.code(409).send({ code: 'request_reused', error: 'this requestId already started a chat with another job', chatId: id });
          }
          const stored = chatProposals.viewOfPid(id, personPid(seedChatId, seedActor.id, b.requestId!));
          let view = stored === null ? null : await chatProposals.servedView(stored);
          const open = id === seedChatId && (askPaths.get(id) !== undefined || chatScopes.get(id) !== undefined);
          if (view === null && open) {
            const seeded = await seedProposal(id, b.seed, b.requestId!, seedActor);
            if ('refused' in seeded) return reply.code(409).send({ ...seeded.refused, chatId: id });
            view = seeded.view;
          }
          return reply.code(200).send({ chatId: id, seats: [], scope: open ? chatScopes.get(id) ?? null : null, refused: [], ...(view !== null ? { proposal: view } : {}), adopted: true });
        }
      }
      const chatId = seedChatId ?? b.chatId ?? randomUUID();
      // A new chat's declaration is its own (an omitted one is "no job cards"): an id reused after a close never inherits
      // the previous chat's (codex r2 on Lane D).
      const openAccepts = b.accepts?.includes('job') === true;
      const requestedRefs = [...(b.repoRef !== undefined ? [b.repoRef] : []), ...(b.repoRefs ?? [])];
      // The scope kind as the open resolves it: the request's, unless an Ask-about-this seed names the repositories.
      let scopeKind = b.scopeKind;
      // A named scope's SHAPE first (studio#323 R4, codex on #664): a body whose kind refuses its own
      // projectId/repoRefs is a 400 — never masked by the project lookup's 404/409 below, nor by a seed's reads.
      // (A seed asked to fill an empty `repo`/`repos` list is checked once it has filled it, below.)
      const seedFills = b.seedFromArtifact !== undefined && requestedRefs.length === 0 && (scopeKind === 'repo' || scopeKind === 'repos');
      const shape = seedFills ? null : namedKindRefusal(scopeKind, b.projectId, [...new Set(requestedRefs)]);
      if (shape !== null) return reply.code(400).send({ error: shape.error });
      // DES-CHAT-ARTIFACTS-001 §6.3 (A1): "Ask about this" on a document no open chat holds. Access first (a person,
      // a document that exists), then the scope rule: a chat in no project, or a project chat whose project is the
      // document's mount and holds every repository the document was made about. Only then are the chat's
      // repositories seeded from that binding — and only when the request names none and no kind that refuses them.
      if (b.seedFromArtifact !== undefined) {
        const seed = parseArtifactRef(b.seedFromArtifact);
        if (seed === null) return reply.code(400).send({ code: 'seed_invalid', error: 'seedFromArtifact must be <mount>/<doc>' });
        if (actorOf(req).kind !== 'human') {
          return reply.code(403).send({ code: 'seed_refused', error: 'only a person can open a chat about a document' });
        }
        // Scope before any read: a project chat may be seeded only from a document in that project.
        const chatMountOf = chatMount(b.projectId);
        if (chatMountOf !== null && seed.mount !== chatMountOf) {
          return reply.code(400).send({
            code: 'seed_out_of_scope',
            error: `${seed.ref} is ${seed.mount === UNFILED_MOUNT ? 'Unfiled' : `in project ${seed.mount}`}, not in project ${b.projectId}; open the chat in its project, or in no project`,
          });
        }
        let root: string | null;
        try {
          root = await projectDocsRoot(adapter, projectSettings, seed.projectId);
        } catch (err) {
          return reply.code(500).send({ error: `cannot read ${seed.ref}: ${message(err)}` });
        }
        const status = root === null ? 'missing' : artifactStatus(root, seed.doc);
        if (status === 'unsupported') {
          return reply.code(501).send({ code: 'seed_unsupported', error: 'this platform cannot read a document without following links in its folders' });
        }
        if (root === null || status === 'missing') {
          return reply.code(404).send({ code: 'seed_not_found', error: `no document ${seed.ref} on this daemon` });
        }
        // The repositories the document was grounded on, as its draft launch resolved them (inferred from the brief or
        // the project's one repository too); the create-time request's list only for a binding that predates that.
        // Read beneath the docs root like every A1 read (crew#1274).
        const grounding = readGroundingBeneath(root, seed.doc);
        if (grounding !== null && 'unreadable' in grounding) {
          return reply.code(409).send({ code: 'seed_binding_unreadable', error: `what ${seed.ref} was made about cannot be read; open the chat without it` });
        }
        const bound = grounding?.repoRefs ?? [];
        if (b.projectId !== undefined && bound.length > 0) {
          const members = new Set((await projectRepoCandidates(adapter, b.projectId)).map((r) => r.repoRef));
          const outside = bound.filter((r) => !members.has(r));
          if (outside.length > 0) {
            return reply.code(400).send({
              code: 'seed_out_of_scope',
              error: `${seed.ref} was made about ${outside.join(', ')}, which project ${b.projectId} does not hold; open the chat in no project`,
            });
          }
        }
        // Seeded: the chat reads the repositories the document was made about, unless the request named its own or a
        // kind that reads every repository (`everything`) or names its repositories by project (`project`). A chat in
        // no project that asked for no repository (`system`, `none`) becomes the document's repository scope; a
        // project chat keeps the kind it asked for.
        const seedable = b.projectId === undefined
          ? scopeKind === undefined || scopeKind === 'repo' || scopeKind === 'repos' || scopeKind === 'system' || scopeKind === 'none'
          : scopeKind === undefined || scopeKind === 'repo' || scopeKind === 'repos';
        if (requestedRefs.length === 0 && bound.length > 0 && seedable) {
          // Only where the binding becomes the chat's repository list does a chat's limit apply (an `everything` or
          // `project` chat, or one that names its own repositories, reads its own scope whatever the binding holds).
          if (bound.length > 32) {
            return reply.code(400).send({ code: 'seed_too_many_repos', error: `${seed.ref} was made about ${bound.length} repositories; a chat reads at most 32 — open it in its project or across all repositories` });
          }
          requestedRefs.push(...bound);
          if (scopeKind === 'system' || scopeKind === 'none') scopeKind = undefined;
        }
        const reshaped = namedKindRefusal(scopeKind, b.projectId, [...new Set(requestedRefs)]);
        if (reshaped !== null) return reply.code(400).send({ error: reshaped.error });
      }
      // Validate the project BEFORE opening seats: a chat has no launch record for the engine to
      // attach against atomically (chats are an in-memory seat pool), so the route validates
      // up-front and attaches right after open — the one non-atomic attach, documented in the ADR
      // changelog. Fail here and no seats were warmed for a filing that could never happen.
      if (b.projectId !== undefined) {
        try {
          const project = await adapter.projectGet(b.projectId);
          if (project === null) {
            return reply.code(404).send({ error: `Project ${b.projectId} not found` });
          }
          if (project.status === 'archived') {
            return reply
              .code(409)
              .send({ error: `project ${b.projectId} is archived and blocks new attachments` });
          }
        } catch (err) {
          return reply.code(501).send({ error: message(err) });
        }
      }
      // crew#1157: a chat that runs a workflow runs a BUILT-IN read-only one, resolved before anything
      // is reserved or warmed (a 400 for a name chats do not run, a 409 for an engine without it).
      let workflow: ChatWorkflow | undefined;
      if (b.workflow !== undefined) {
        let presets: Awaited<ReturnType<typeof adapter.listPresets>> = [];
        try {
          presets = typeof adapter.listPresets === 'function' ? await adapter.listPresets() : [];
        } catch {
          presets = [];
        }
        const resolved = resolveChatWorkflow(b.workflow, presets);
        if (!resolved.ok) return reply.code(resolved.status).send({ error: resolved.error });
        workflow = resolved.workflow;
      }
      const statementOpts = { analysis: workflow !== undefined, make: chatProposals.digest(chatId, openAccepts, { appearance: false }) };
      // A chat id this daemon already holds a scope for is LIVE: re-preparing its scratch root and
      // re-opening it would overwrite the statement its seats are reading and (on a changed scope)
      // evict them mid-conversation (Copilot, #518). Close it first, or let the daemon mint the id.
      // A promoted job keeps the live transcript until its final hold ends. Reusing its file would
      // give the next chat the previous messages. Only an authenticated resume may use that file.
      if (security.authMode === 'required') {
        const live = chatTranscripts?.pathOf(chatId);
        const resume = chatResumes.has(chatId) && req.headers['x-crew-internal-resume'] === resumeSecret;
        if (resume && !chatHistory?.ownedBy(chatId, actorOf(req).id)) return reply.code(404).send({ error: 'Chat not found' });
        if (!resume && live && existsSync(live) && !chatScopes.has(chatId)) {
          return reply.code(409).send({ error: 'That chat id is still in use. Omit chatId to start a new conversation.' });
        }
      }
      const token = chatScopes.reserve(chatId);
      if (token === null) {
        const state = chatScopes.stateOf(chatId);
        return reply.code(409).send({
          error:
            state === 'held'
              ? `chat ${chatId} is closing (its DELETE is still settling); retry in a moment, or omit chatId to mint a fresh one`
              : state === 'closing'
                ? `chat ${chatId} is closing; wait for its chatClosed (a few seconds at most) before reusing the id, or omit chatId to mint a fresh one`
                : `chat ${chatId} is already open on this daemon; DELETE /chats/${chatId} first, or omit chatId to mint a fresh one`,
        });
      }
      // DES-CATALOG-002 §4.6: this open owns the id now: its declaration is the chat's (an omitted one is "no job cards").
      // A refused open (409 above) never touched the live chat's (codex r3).
      chatAccepts.set(chatId, openAccepts);
      chatAcceptsOnboard.set(chatId, b.accepts?.includes('onboard') === true);
      chatAcceptsCut.set(chatId, b.accepts?.includes('cut') === true);
      // DC-S7: the in-force rules the statement lists; recorded as "told" only once the open succeeds.
      let inForceAtOpen: ConformanceRule[] = [];
      // Everything below either ends in `chatScopes.set(chatId, …, token)` or releases the reservation.
      try {
      // The scope (crew#502): explicit repos (`repoRefs`, the legacy `repoRef` merged in) or the
      // project's members — each ref checked against the registry, EVERY missing one named — else
      // none. Resolved before any seat warms: a 404 here warmed nothing.
      const scopeRequest: ChatScopeRequest = {
        chatId,
        ...(b.projectId !== undefined ? { projectId: b.projectId } : {}),
        repoRefs: requestedRefs,
        ...(scopeKind !== undefined ? { kind: scopeKind } : {}),
      };
      const resolution = await resolveScope(scopeRequest, req);
      if (!resolution.ok) {
        chatScopes.release(chatId, token);
        return reply.code(resolution.status).send({
          error: resolution.error,
          ...(resolution.missing !== undefined ? { missing: resolution.missing } : {}),
          ...(resolution.code !== undefined ? { code: resolution.code, path: resolution.path ?? null } : {}),
        });
      }
      const { scope, engine } = resolution;
      try {
        // Cleans up only what it created itself on failure (Copilot, #518).
        // DC-S7: the seats learn the project's in-force rules from the statement (cap 20, severity
        // order); the service remembers what they were told so a later landing can be prefaced.
        inForceAtOpen = (await considerations.inForceFor(scope.projectId ?? null)).rules;
        // The scratch root is shared by id: an open whose reservation a DELETE cancelled while it
        // was resolving must not write (or later remove) the root a newer open now holds
        // (codex on #808 r3, 3).
        if (!chatScopes.owns(chatId, token)) {
          return reply.code(409).send({ error: `chat ${chatId} was closed while it was being opened; open it again` });
        }
        prepareChatScratch(chatId, scope, inForceAtOpen, { ...statementOpts, ...voiceFor(scope.projectId) });
      } catch (err) {
        // The helper removes only what it created itself (a pre-existing root is preserved) —
        // nothing more is removed here (codex on #808 r4, 3).
        chatScopes.release(chatId, token);
        return reply
          .code(500)
          .send({ error: `cannot prepare the chat's scratch root ${scope.cwd}: ${message(err)}` });
      }
      // The DEFAULT seats are the roster seats the daemon's own admission admits (F-2R2-007,
      // F-2R2-009): the seat's auth standing (a signed-out seat is refused up front, with the
      // reason, instead of failing its first turn — the same predicate `GET /roster` reports as
      // `council_eligible`) and, for a SCOPED chat, the engine's rule restated (only a seat whose
      // ACP adapter asks permissions or whose record arms the kernel write floor can be held to
      // read-only roots — with the default roster that is claude and opencode). Every seat dropped
      // here is NAMED on the response (`refused`) and in the thread (`chatSeatRefused`), so a
      // person can see why pi is missing. Explicit `clis` are passed through as asked; the engine
      // refuses per seat with its reason, which is copied into `refused` too.
      // A chat is SCOPED — held to read-only roots — when it reads repositories by its kind. `none`
      // and `system` (studio#323 R4: the platform itself, no repository) read none, so they take the
      // unscoped admission and open on an engine that predates chat scope.
      const scoped = scope.kind !== 'none' && scope.kind !== 'system';
      // ASK-C2: a single-repo ask launches BOUND (the run holds the repository read-only), so every
      // seat in standing is eligible; a wider repository scope keeps the structural rule.
      const admissionKind = scope.kind === 'repos' && scope.repos.length === 1 ? 'path-bound' : 'path';
      const refused: ChatSeatRefusal[] = [];
      // The standing roster, read ONCE: the default admission below and the engine-drop
      // attribution after the engine's open both consult it (F-A45-011).
      const standing = rosterWithStanding();
      // ASK-C1: admission applies to the DEFAULT roster and to seats NAMED in `clis` alike — the
      // engine no longer refuses a seat at open (nothing is warmed), so this is the only gate
      // between a request and the eligible roster the path launches with. The sign-in standing
      // is part of it for a named seat too: the launch hands the engine the same standing roster,
      // which benches a signed-out seat (codex on #808 r2, 5) — admitting it here would only move
      // the refusal to a launch that cannot start. An unknown key is refused by name.
      const candidates: Array<(typeof standing)[number] | { key: string }> =
        b.clis !== undefined
          ? b.clis.map((key) => standing.find((s) => String(s.key) === key) ?? { key })
          : standing;
      const clis: string[] = [];
      for (const seat of candidates) {
        const key = String(seat.key);
        if (!('auth' in seat)) {
          refused.push({ cliKey: key, reason: `seat '${key}' is not in the roster`, source: 'scope' });
          continue;
        }
        const admission = chatSeatAdmission(
          // IG1-crew-2: the standing seat carries the engine's `governance_class` and the pin
          // reading, so a scoped ask admits by the seat's governance mode (reason names it).
          seat as StandingSeat,
          seat.auth ?? 'unknown',
          scoped,
          admissionKind,
        );
        if (admission.ok) clis.push(key);
        else refused.push({ cliKey: key, reason: admission.reason, source: admission.source });
      }
      if (clis.length === 0) {
        if (chatScopes.release(chatId, token)) removeChatScratch(scope.cwd, chatScopes.base);
        return reply.code(409).send({
          error:
            (scoped && admissionKind === 'path'
              ? 'no seat in standing can be held to an ask that reads several repositories (or a project) ' +
                'the run cannot bind; scope the ask to one repository, sign a seat in, or open it unscoped'
              : refused.some((r) => r.source === 'engine')
                ? 'no seat picked for this ask can take a turn: every one is signed out, disabled, or benched by the ' +
                  'engine in a recent run (out of quota, say); sign another seat in from the Helpers page, turn one ' +
                  'back on, or wait for the bench to lift'
                : 'no seat in the roster can take a turn (every seat is signed out or disabled); sign a seat ' +
                  'in from the Helpers page, or name seats with `clis`') + ' — see refused',
          refused,
        });
      }
      // crew#1157: a workflow chat is ONE seat — the operator's pick (`primary`), else the first
      // admitted seat in roster order. The others are not refused; they simply do not sit this chat.
      if (workflow !== undefined) {
        const one = b.primary !== undefined && clis.includes(b.primary) ? b.primary : clis[0]!;
        clis.splice(0, clis.length, one);
      }
      try {
        // DES-ASK-TEAM-CHAT-001 §5.1 (ASK-C1): an open resolves the scope and ELIGIBILITY and warms
        // nothing — the chat is a path its first message launches, and the engine picks the PA
        // then (`path.started.selection`). Crew owns eligibility; the engine owns the pick.
        if (b.primary !== undefined && !clis.includes(b.primary)) {
          if (chatScopes.release(chatId, token)) removeChatScratch(scope.cwd, chatScopes.base);
          return reply.code(400).send({
            error:
              `primary names a seat that is not eligible for this chat: ${b.primary}` +
              ` (eligible: ${clis.join(', ')})`,
            refused,
          });
        }
        const seats: Array<{ cliKey: string; ok: boolean; error?: string }> = clis.map((cliKey) => ({
          cliKey,
          ok: true,
        }));
        let projectAttachError: string | undefined;
        let attachedMemberId: string | undefined;
        // Whether THIS open wrote the chat → project index entry (so its cleanup removes only its
        // own — a newer open of the id may hold one; codex on #808 r4, 2).
        let indexedHere = false;
        if (b.projectId !== undefined) {
          try {
            const { member, created } = await adapter.projectMemberAttach(
              b.projectId,
              'crew.chat',
              chatId,
            );
            if (created) attachedMemberId = member.id;
            // The attach awaited: publish the membership only while this open still holds the id —
            // a cancelled open's filing would overwrite the replacement's (the failed `set` below
            // detaches what was created).
            if (created && chatScopes.owns(chatId, token)) {
              projects.index.set(chatId, b.projectId);
              indexedHere = true;
              projects.bus?.emit(
                MEMBERSHIP_ATTACHED,
                { project_id: b.projectId, member: { kind: 'crew.chat', ref: chatId }, actor: actorOf(req).id },
                membershipAttachedKey(b.projectId, 'crew.chat', chatId, member.attached_at),
              );
            }
          } catch (err) {
            // The chat is open and usable; the filing failed. Said on the 201 rather than failing
            // the open — the caller can re-attach via POST /projects/:id/members.
            projectAttachError = message(err);
          }
        }
        if (!chatScopes.set(chatId, scope, token, refused, engine, scopeRequest)) {
          // The reservation was cancelled while the open was in flight — an engine `chatClosed` or a
          // `DELETE` for this id (Copilot, #518). Nothing was recorded; tear the chat down (scratch
          // root and the filing just made) instead of returning a stale 201. No path record exists
          // yet (it is published below, after the scope is committed), and the scratch root is this
          // open's only while no newer open holds the id — a replacement opened meanwhile shares the
          // directory (codex on #808 r2, 3).
          if (!chatScopes.has(chatId)) removeChatScratch(scope.cwd, chatScopes.base);
          if (b.projectId !== undefined && attachedMemberId !== undefined) {
            await adapter.projectMemberDetach(b.projectId, attachedMemberId).catch(() => false);
            if (indexedHere) projects.index.delete(chatId);
          }
          return reply.code(409).send({
            error: `chat ${chatId} was closed while it was being opened; open it again`,
          });
        }
        // ASK-C1: the path record — published only now, with the scope committed, so a message
        // cannot launch against a scope that is still being filed (codex on #808 r2, 4).
        // IG1-crew-1: with the admitted seats' records and the scope kind, so the path's view
        // names the PA's governance mode.
        askPaths.open(chatId, clis, b.primary, {
          seats: standing.filter((s) => clis.includes(String(s.key))) as unknown as GovernanceSeatInput[],
          scopeKind: !scoped ? 'unscoped' : admissionKind === 'path-bound' ? 'scoped_bound' : 'scoped',
        }, workflow);
        // Register roots for path rewriting (crew#618): absolute host paths in seat replies are
        // rewritten to repo-relative form before being stored in the transcript.
        if (chatTranscripts !== undefined && scope.repos.length > 0) {
          const roots: ChatRepoRoot[] = scope.repos.map((r) => ({ absRoot: resolve(r.rootPath), name: r.name }));
          chatTranscripts.registerRoots(chatId, roots);
        }
        // DC-S7: only a chat that actually OPENED is preface-eligible — recorded here, after the scope
        // is published, so a refused open leaves no per-chat state behind (codex r1).
        considerations.noteChatOpen(chatId, inForceAtOpen);
        // DES-SYSTEM-CHAT: the history entry (kept after the chat ends; only DELETE removes it).
        try {
          chatHistory?.opened(chatId, {
            startedOn: b.startedOn,
            resume: chatResumes.has(chatId) && req.headers['x-crew-internal-resume'] === resumeSecret,
            // What this chat was opened with (ids only, bounded): a closed chat is resumed from it.
            opening: { ...(chatResumes.has(chatId) && req.headers['x-crew-internal-resume'] === resumeSecret && legacyResumes.has(chatId) ? { legacy: true as const } : {}), ...(scopeKind !== undefined ? { scopeKind } : {}), ...(b.projectId !== undefined ? { projectId: b.projectId } : {}), repoRefs: [...new Set(requestedRefs)], ...((b.primary ?? clis[0]) !== undefined ? { primary: (b.primary ?? clis[0])! } : {}), clis: [...clis] },
            cli: b.primary ?? clis[0] ?? null,
            actorId: security.authMode === 'required' ? actorOf(req).id : null,
            // A2: an ended chat's proposal frames still name its project.
            projectId: scope.projectId ?? null,
          });
        } catch (err) {
          req.log.warn({ chatId }, `chat history entry not written: ${message(err)}`);
        }
        // crew#1422: the instance this request opened, so a retry answers that chat and never another one under the id.
        // A failure here is logged, never thrown into an open that already published the chat.
        if (b.seed !== undefined && seedActor !== null) {
          const state = chatHistory?.stateOf(chatId) ?? null;
          try {
            if (state === null) throw new Error('no history entry');
            seedRequests!.set(chatId, { instance: state.instance, digest: requestDigest(seedBody(b.seed, b.requestId!)), actorId: seedActor.id, at: Date.now() });
          } catch (err) {
            req.log.warn({ chatId }, `seed request not recorded (a retry of it cannot find this chat): ${message(err)}`);
          }
        }
        // The thread learns of every refused seat the way it learns of everything else — a frame
        // on /ws — AFTER the scope is published, so a reader never sees a refusal for a chat it
        // cannot yet look up.
        for (const r of refused) {
          runtime.broadcast?.({
            type: 'chatSeatRefused',
            chat: chatId,
            cliKey: r.cliKey,
            reason: r.reason,
            source: r.source,
            ...(b.projectId !== undefined ? { project_id: b.projectId } : {}),
          } as CoreEvent);
        }
        // crew#641: a chat with exactly ONE warm seat cannot disagree with itself — disclosed
        // prominently so the caller does not have to reason about the refused[] array.
        const warm = seats.filter((s) => s.ok);
        const singleSeat = warm.length === 1 ? singleSeatDisclosure(warm[0]!.cliKey, refused, 'open') : undefined;
        // DES-CATALOG-002 §4.6: the seeded chat's proposal, made once the chat exists (idempotent by its request id).
        const seeded = b.seed !== undefined && seedActor !== null ? await seedProposal(chatId, b.seed, b.requestId!, seedActor) : null;
        const seedOut = seeded === null ? {} : 'view' in seeded ? { proposal: seeded.view } : { seedRefused: seeded.refused };
        return reply.code(201).send({
          chatId,
          seats,
          scope,
          refused,
          ...seedOut,
          ...(workflow !== undefined ? { workflow: workflow.name } : {}),
          ...(projectAttachError !== undefined ? { projectAttachError } : {}),
          ...(singleSeat !== undefined ? { singleSeat } : {}),
        });
      } catch (err) {
        // Nothing warmed: the scratch root prepared above must not linger — removed under the SAME
        // base the resolver created it in (Copilot, #518), fail-closed like every removal; only
        // while the root is still this open's (codex on #808 r3, 3).
        if (chatScopes.release(chatId, token)) removeChatScratch(scope.cwd, chatScopes.base);
        return reply.code(400).send({ error: message(err) });
      }
      } finally {
        // A reservation that never became a scope (any early return above) must not pin the id —
        // token-guarded, so a reservation that is no longer ours is left alone.
        chatScopes.release(chatId, token);
      }
    },
  );

  /**
   * The ONE 409 `turn_in_flight` body (review NIT): the send route and the re-seat route refuse for
   * the same reason and promise the same shape, so they build it in one place and cannot drift.
   * `nothingHappened` names what did NOT happen on this route — their only difference.
   */
  const turnInFlightBody = (
    chatId: string,
    inFlight: NonNullable<ReturnType<ChatTurnIndex['inFlight']>>,
    nothingHappened: string,
  ) => ({
    code: 'turn_in_flight' as const,
    error:
      `${inFlight.busy.join(', ')} ${inFlight.busy.length === 1 ? 'is' : 'are'} still answering the previous ` +
      `message in this chat (turn ${inFlight.turnId}, ${Math.round(inFlight.ageMs / 1000)}s ago: ` +
      `“${inFlight.excerpt}”) — wait for the reply, or target only idle seats. ${nothingHappened}`,
    chatId,
    turn: inFlight,
  });

  const ChatMessageSchema = z.strictObject({
    text: z.string().min(1).max(65536),
    targets: z.array(z.string().min(1)).min(1).max(8).optional(),
    /** (api-types 0.137.0) Attachment ids from `POST /chats/:id/attachments`. */
    attachments: z.array(z.string().min(1).max(64)).optional(),
    /** (api-types 0.169.0, DES-CHAT-ARTIFACTS-001 §5.1) What studio shows beside the message. */
    context: ChatMessageContextSchema.optional(),
    /** (api-types 0.192.0, DES-CATALOG-002 §4.6) What the client renders (`['job']`): the newest declaration wins. */
    accepts: z.array(z.enum(['job', 'onboard', 'cut'])).max(4).optional(),
  });
  // DES-CHAT-ARTIFACTS-001 §5.1 (A1): what a turn's block reads — the docs roots, the decorated runs (project,
  // document and chat ids), unit outputs and the acceptance line. One set of deps, so the block and the run pages
  // read the same records.
  const chatContextDeps: ChatContextDeps = {
    docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
    runs: async () => (await adapter.sessionsDetail()).map((v) => decorateRun(v)),
    workOutput: async (unitId) => (typeof adapter.workOutput === 'function' ? adapter.workOutput(unitId) : null),
    acceptanceLine: async (view) => (await acceptanceViewOf(view, {})).summary.line,
    followUpCount: async (view) => {
      const found = await evaluatorFollowUps(view);
      if (found === undefined) throw new Error('follow-ups not readable');
      return found.length;
    },
    docStyle: (root, doc) => {
      const g = readGroundingBeneath(root, doc);
      return g !== null && 'style' in g ? g.style : undefined;
    },
    cutBridge: (projectId) => cutBridgeFor(projectId),
  };
  // DES-CHAT-ARTIFACTS-001 §4 (A2): proposals. Resolved from crew's own records (the same reads the turn block uses);
  // records go to the live transcript, or the kept history copy once the chat has ended.
  // A dollar figure only from a run whose EVERY dispatched attempt of every agent step reported a price (DES §4.2).
  const proposalCosts = async (view: SessionView): Promise<number | null> =>
    runCostFromEvents(view, (await adapter.runEvents(view.session.id)) as Array<Record<string, unknown>>);
  /**
   * (DES-CATALOG-002 §2.5) A run is reshapeable only while it waits at its first WORK-plan approval (a PA's scope-only
   * rev 1 may be accepted): the gate's ord and plan revision as read, which the Reject is then bound to.
   */
  const reshapeEligibility = async (runId: string): Promise<{ refusal: { code: number; body: Record<string, unknown> } } | { ord: number; planRev: number }> => {
    const after = (why: string) => ({ refusal: { code: 409, body: { code: 'reshape_after_work', error: `run ${runId} ${why}: change it with the plan's own edit, or start a new job` } } });
    const run = await adapter.runView(runId);
    if (run === undefined) return { refusal: { code: 404, body: { error: 'Run not found' } } };
    if (run.session.status !== 'awaiting_human') return after('is not waiting at its plan');
    const held = await gateOfRecord(run, undefined);
    // crew#2024: the run's log cannot be read now, so whether it waits at its plan is not known: 503, not "after work".
    if (isGateHistoryRefusal(held)) return { refusal: held.refusal };
    if ('refusal' in held || held.gateKind !== 'plan_approval' || held.gated === undefined) return after('is not waiting at its plan');
    const rows = await busRows(adapter.busDbPath, runId);
    if (workPlanAccepted(rows)) return after('is past its first plan approval');
    const planRev = openPlanGateRev(rows);
    if (planRev === undefined) return after('holds a plan whose version could not be read');
    return { ord: held.gated.ord, planRev };
  };
  /** The held plan answered Reject (`reshaped`) for a reshape, bound to the ord and revision just read. */
  const reshapeReject = async (runId: string, actor: import('../core/types.js').Actor, pid: string, expect?: { ord: number; planRev: number }): Promise<{ code: number; body: Record<string, unknown> } | null> => {
    const elig = await reshapeEligibility(runId);
    if ('refusal' in elig) return elig.refusal;
    // A reshape offered on one plan version answers only that version (Lane D, codex r1): a plan revised since is
    // gate_changed, and the engine checks the same expectation inside its decision.
    if (expect !== undefined && (expect.ord !== elig.ord || expect.planRev !== elig.planRev)) {
      return { code: 409, body: { code: 'gate_changed', error: `run ${runId}'s plan changed since this was offered (now version ${elig.planRev}); look at it again`, openOrd: elig.ord, planRev: elig.planRev } };
    }
    const out = await decideGate(runId, { approve: false, action: 'reject', amend: 'reshaped', ord: elig.ord, planRev: elig.planRev }, actor, { reshape: pid });
    return out.code === 200 ? null : { code: out.code, body: (out.body ?? {}) as Record<string, unknown> };
  };
  const chatProposals = new ChatProposals({
    verifyAnswer: (chatId, projectId, records, quote) => verifyAnswerQuote(records, { chatId, projectId }, answerSource(chatId), quote),
    flags: () => chatArtifactFlags,
    // (DES-CATALOG-002 §2.d piece 4, CS4) The sources a job's pick lists: the project's sources with their switches.
    ...(runtime.dataGate !== undefined && runtime.runSourcePicks !== undefined
      ? {
          jobSources: (projectId: string | null) => projectSources(projectId, runSourcesDeps(runtime.dataGate!)),
          webReason: (projectId: string | null) => webScopeReason(projectId, {
            scopedElsewhere: (p) => runtime.dataGate!.webScopedElsewhere(p),
            projectName: async (id) => (await adapter.projectGet(id).catch(() => null))?.name ?? null,
          }),
        }
      : {}),
    // A5 (DES §6.1-6.2): the person's own edits a refine keeps, from the document's lineage (fail closed: an error
    // blocks the card, since the landing guard could never pass). Only where a real refine can run.
    ...(runtime.docBindings !== undefined && runtime.launchBoundRefine !== undefined ? { protectedEdits: async (artifactRef: string, version: number, touch: readonly string[]) => {
      const ref = parseArtifactRef(artifactRef);
      const root = ref === null ? null : await projectDocsRoot(adapter, projectSettings, ref.projectId);
      if (ref === null || root === null) return { ok: false, error: 'the document is not on this daemon' };
      const steps = lineageSteps(root, ref.doc, version, (runId) => runtime.docBindings?.allowOf(runId) ?? []);
      if (steps === null) return { ok: false, error: `its versions up to v${version} could not be read` };
      const mapped = await protectedEdits(steps, touch);
      return mapped.ok ? { ok: true as const, entries: mapped.entries } : mapped;
    } } : {}),
    catalog: CATALOG_SEEDS,
    records: (chatId) => chatHistory?.messages(chatId) ?? chatTranscripts?.read(chatId) ?? [],
    append: (chatId, record) => {
      if (chatHistory?.stateOf(chatId)?.status === 'closed') return chatHistory.appendKept(chatId, record);
      return chatTranscripts?.appendProposalRecord(chatId, record) ?? false;
    },
    instanceOf: (chatId) => chatHistory?.stateOf(chatId)?.instance ?? null,
    projectOf: (chatId) => chatScopes.get(chatId)?.projectId ?? chatHistory?.stateOf(chatId)?.projectId ?? null,
    chat: (chatId) => {
      const scope = chatScopes.get(chatId);
      if (scope === undefined) return null;
      const path = askPaths.get(chatId);
      return {
        projectId: scope.projectId ?? null,
        repos: scope.repos.map((r) => ({ id: r.id, name: r.name })),
        lead: path?.pa ?? path?.primary ?? null,
        seats: path?.eligible ?? [],
        analysis: path?.workflow !== undefined,
      };
    },
    // studio#1094: the person route owns admission; the open's resolver validates their first repo pick.
    pickFirstRepo: async (chatId, repoRef, actor, pid) => {
      const previous = chatScopes.get(chatId);
      if (previous === undefined) return { ok: false, status: 409, error: CHAT_ENDED };
      if (previous.repos.length > 0) return { ok: false, status: 409, error: `chat ${chatId} already has a repository in scope` };
      if (previous.kind === 'everything') return { ok: false, status: 409, error: `chat ${chatId} already reads every registered repository` };
      const request: ChatScopeRequest = {
        chatId,
        ...(previous.projectId !== undefined ? { projectId: previous.projectId } : {}),
        repoRefs: [repoRef],
      };
      const resolution = await resolveChatScope(request, {
        ...chatScopeDeps(adapter),
        scratchBase: chatScopes.base,
        log: (m) => app.log.warn(m),
        ...(runtime.entityCount !== undefined ? { entityCount: runtime.entityCount } : {}),
        ...(runtime.freshenCheckout !== undefined ? { freshen: runtime.freshenCheckout } : {}),
      });
      if (!resolution.ok) return { ok: false, status: resolution.status, error: resolution.error };
      const { scope, engine } = resolution;
      const rules = (await considerations.inForceFor(scope.projectId ?? null)).rules;
      // No await from the stale-slot check through the recorded pick.
      if (chatScopes.get(chatId) !== previous) return { ok: false, status: 409, error: `chat ${chatId}'s scope changed while the repository was being picked; try again` };
      try {
        prepareChatScratch(chatId, scope, rules, {
          analysis: askPaths.get(chatId)?.workflow !== undefined,
          make: chatProposals.digest(chatId, chatAccepts.get(chatId) === true, { appearance: false }),
          ...voiceFor(scope.projectId),
        });
      } catch (err) {
        return { ok: false, status: 500, error: `cannot prepare the chat's scratch root ${scope.cwd}: ${message(err)}` };
      }
      if (!chatScopes.pickFirstRepo(chatId, previous, scope, engine, request)) return { ok: false, status: 409, error: `chat ${chatId}'s scope changed while the repository was being picked; try again` };
      chatTranscripts?.registerRoots(chatId, scope.repos.map((r) => ({ absRoot: resolve(r.rootPath), name: r.name })));
      askPaths.rescope(chatId, 'scoped_bound');
      audit.record('chat.scope.repo_picked', actor, { detail: { chatId, pid, repoRef: scope.repos[0]!.id, from: previous.kind } });
      return { ok: true, name: scope.repos[0]!.name };
    },
    rosterEligible: () => proposalRoster(rosterWithStanding()),
    sameSeatCheck: async (seat) => {
      const record = (rosterWithStanding() as SeatRecord[]).find((s) => s.key === seat);
      if (record === undefined) return { ok: false, blocker: `${seat} is not on the roster` };
      await discoveredModels.ensure(seat);
      return planSameSeatCheck(record, discoveredModels, typeof record['display_name'] === 'string' ? record['display_name'] : seat);
    },
    coverage: (keys, bound, relaunch) => {
      const p = { seats: { keys: [...keys], lead: keys[0] ?? null, label: '' }, ...(relaunch !== undefined ? { relaunch } : {}) };
      const { roster } = jobLaunchRoster(launchRosterNaming(rosterWithStanding({ launch: true }), p.seats.lead ?? undefined, keys), p);
      return readJudgeCoverage(engineRosterJson(JSON.stringify(roster)), bound, runtime.judgeCoverage ?? CoreAdapter.judgeCoverage);
    },
    // (F1/F2) Agents › "Use <seat> for new work": the pool every new chat job and document is drawn from.
    newWorkSeats: readNewWorkSeats,
    runs: async () => (await adapter.sessionsDetail()).map((v) => decorateRun(v)),
    runHiddenFromChat,
    chatOfRun: (runId) => runTimingIndex.chatIdFor(runId),
    isAskPath: (runId) => runTimingIndex.isAskPath(runId),
    docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
    projectName: async (projectId) => (await adapter.projectGet(projectId).catch(() => null))?.name ?? null,
    projectRepos: async (projectId) => (await projectRepoCandidates(adapter, projectId, (m) => app.log.warn(m))).map((r) => ({ id: r.repoRef, name: r.name })),
    attachments: (chatId) => chatAttachments.list(chatId).map((a) => ({ id: a.id, name: a.name, bytes: a.bytes, mediaType: a.mediaType })),
    repoIds: async () => new Set((await adapter.listRepos()).map((r) => r.id)),
    workflowSteps: async (name, projectId) => {
      // The preset a launch in this project resolves first (a project row wins over a global one), then the def.
      const presets = await adapter.listPresets(projectId ?? undefined).catch(() => [] as Preset[]);
      const preset = presets.find((p) => p.name === name && p.scope !== 'global') ?? presets.find((p) => p.name === name);
      if (preset !== undefined && preset.steps.length > 0) return preset.steps.length;
      const phases = adapter.getWorkflow(name)?.phases;
      return phases !== undefined && phases.length > 0 ? phases.length : null;
    },
    runCostUsd: proposalCosts,
    registry: proposalLaunchers,
    // DES-CATALOG-002 §4.6: job proposals, resolved against the catalog a launch in the chat's project reads.
    jobs: () => chatJobProposalsOn,
    reshapeReject,
    // DES-CATALOG-002 §2.4: a chat job's run as typed plan edits read it (held at a plan gate, its ord and revision).
    heldPlan: async (runId) => {
      const run = await adapter.runView(runId);
      if (run === undefined) return null;
      if (['completed', 'failed', 'cancelled'].includes(String(run.session.status))) {
        const followUps = (await evaluatorFollowUps(run).catch(() => undefined))?.length ?? 0;
        return { state: 'ended', status: String(run.session.status), followUps };
      }
      if (run.session.status !== 'awaiting_human') return { state: 'running' };
      const held = await gateOfRecord(run, undefined);
      // crew#2024: not known now, so neither "held" nor "running" is said: the readers take a throw as no answer.
      if (isGateHistoryRefusal(held)) throw new Error(held.refusal.body.error);
      if ('refusal' in held || held.gateKind !== 'plan_approval' || held.gated === undefined) return { state: 'running' };
      const rows = await busRows(adapter.busDbPath, runId);
      const planRev = openPlanGateRev(rows);
      if (planRev === undefined) return { state: 'running' };
      const lead = (run.session as { primary?: unknown }).primary;
      return { state: 'held', ord: held.gated.ord, planRev, reshapeable: !workPlanAccepted(rows), lead: typeof lead === 'string' ? lead : null };
    },
    preflight: async (p) => {
      if (p.rigorProfile !== undefined) {
        if (!addonSupportsRigorProfiles() || (p.launch !== undefined && p.launch !== 'run') || p.shape === undefined) return 'This workflow does not offer a starting rigor choice.';
        const served = await servedFor(shapeReads, p.filedIn.projectId ?? undefined);
        const resolved = resolveOption(p.shape.card, p.shape.option, served);
        if (resolved === null || resolved.workflow === null || SELF_SEATED.has(resolved.workflow) || !supportsHelperGateChoice(resolved, served)) {
          return 'This workflow does not offer a starting rigor choice.';
        }
      }
      if (p.helperGateSeats !== undefined) {
        if (!addonSupportsHelperGates() || (p.launch !== undefined && p.launch !== 'run') || p.shape === undefined) return 'This workflow cannot use Helpers as gates.';
        const served = await servedFor(shapeReads, p.filedIn.projectId ?? undefined);
        const resolved = resolveOption(p.shape.card, p.shape.option, served);
        if (resolved === null || resolved.workflow === null || SELF_SEATED.has(resolved.workflow) || !supportsHelperGateChoice(resolved, served)) {
          return 'This workflow cannot use Helpers as gates.';
        }
        await rosterWithStanding.ready?.();
        const roster = rosterWithStanding({ launch: true });
        const lead = roster.find((seat) => seat.key === p.seats?.lead);
        const used = new Set<string>();
        if (lead !== undefined) {
          used.add(lead.key.split('#')[0]!);
          if (typeof lead.binary === 'string') used.add(lead.binary);
        }
        for (const key of p.helperGateSeats) {
          const seat = roster.find((row) => row.key === key);
          if (seat === undefined || primaryRefusal(key, JSON.stringify(roster)) !== null) return `Selected reviewer ${key} is unavailable.`;
          const family = key.split('#')[0]!;
          const binary = typeof seat.binary === 'string' ? seat.binary : family;
          if (used.has(family) || used.has(binary)) return `Choose a different CLI for ${key}; reviewers must be independent of the lead and each other.`;
          used.add(family);
          used.add(binary);
        }
      }
      // The project it files into still takes runs: an archived one refuses every new attachment (codex r6).
      if (p.filedIn.projectId !== null && p.filedIn.projectId !== DEFAULT_PROJECT_ID) {
        const project = await adapter.projectGet(p.filedIn.projectId).catch(() => null);
        if (project === null) return `the project ${p.filedIn.label} is no longer on this daemon`;
        if (project.status === 'archived') return `the project ${p.filedIn.label} is archived; restore it first`;
      }
      // A repository job's repository is still registered and its folder is still there (the launch's own refusal,
      // checked before a reshape answers its held plan; codex r5).
      const repoRef = p.repoRefs?.[0];
      // A compose reads its requirements' own repositories (checked below), not the chat's (pi r6).
      if (repoRef !== undefined && p.launch !== 'compose') {
        const entry = (await adapter.listRepos().catch(() => [])).find((r) => r.id === repoRef);
        if (entry === undefined) return `${p.repos[0] ?? repoRef} is no longer registered on this daemon`;
        const missing = repoFolderMissing(entry);
        if (missing !== null) return String((repoFolderMissingBody(missing) as { error?: unknown }).error ?? `${entry.name}'s folder is missing`);
        if (p.shape?.card === 'map-requirements') {
          const req = p.inputs?.['requirements'];
          if (req?.kind !== 'requirements') return 'pick the requirements first';
          try {
            await requirementsMapEvidence(adapter, entry, req.refs);
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        }
      }
      if (p.launch !== 'compose') return null;
      const req = p.inputs?.['requirements'];
      if (p.filedIn.projectId === null) return 'a backlog needs a project';
      if (req === undefined || req.kind !== 'requirements') return 'pick the requirements first';
      const steer = (p.brief ?? p.words ?? '').trim();
      if (steer.length > 500) return 'A backlog takes a steer of at most 500 characters: say it shorter';
      return composePreflight(adapter, p.filedIn.projectId, req.refs, steer === '' ? undefined : steer);
    },
    qeOff: async () => addonSupportsQeOverride() && (await qeAcceptanceNow()) === 'off',
    powerRefusal: chatJobPowerRefusal,
    reviewAuthors: async (repoRef, words) => {
      const root = await repoRootOf(repoRef);
      if (root === undefined) return null;
      const ex = await reviewChangeExclusion(words, reviewChangeDeps(repoRef, root));
      return ex.ok ? { seats: ex.excludeSeats, sameCli: sameCliKeys(ex.excludeSeats, rosterWithStanding()), ...(ex.provenance === 'unknown' && ex.why !== undefined ? { unknown: ex.why } : {}) } : null;
    },
    powerPresets: async (projectId) => {
      if (!powerSupported() || ((await adapter.getSettings()).powerModeDefault ?? true) === false || typeof adapter.listPresets !== 'function') return null;
      // The launch's own source (namesPreset): this project's presets, else the global ones.
      const presets = await adapter.listPresets(projectId !== null && projectId !== DEFAULT_PROJECT_ID ? projectId : undefined);
      const effective = new Map<string, Preset>();
      for (const preset of presets) {
        const previous = effective.get(preset.name);
        if (previous === undefined || previous.scope === 'global' && preset.scope !== 'global') effective.set(preset.name, preset);
      }
      return new Set([...effective.values()].filter((preset) => !isToolOnly(preset)).map((preset) => preset.name));
    },
    acceptsJobs: (chatId) => chatAccepts.get(chatId) === true,
    standInsFor: (workflow) => typeof adapter.supportsStandIns === 'function' && adapter.supportsStandIns() && noStandInsKind(workflow) === null,
    acceptsOnboard: (chatId) => chatAcceptsOnboard.get(chatId) === true,
    acceptsCut: (chatId) => chatArtifactFlags.cut === true && chatAcceptsCut.get(chatId) === true,
    cut: { bridgeFor: (projectId) => cutBridgeFor(projectId) },
    onboard: {
      ...onboardReads,
      originOf,
      probe: (url) => probeGitUrl(url),
      // POST /repos's own intake refusal (no garden, an old one, the state home): the card says it before anyone presses.
      onboardRefusal: async () => {
        const refused = await onboardRefusal();
        if (refused === null) return null;
        const why = (refused.body as { error?: unknown }).error;
        return `this daemon can't onboard a repository now: ${typeof why === 'string' && why !== '' ? why : `refused (${refused.status})`}`;
      },
    },
    served: (projectId) => servedFor(shapeReads, projectId ?? undefined),
    turnLive: (chatId, turnId) => chatTurns.turnsOf(chatId).some((t) => t.turnId === turnId),
    broadcast: (frame) => runtime.broadcast?.(frame),
    audit: (event, actor, detail) => {
      audit.record(event, actor, { detail });
    },
    log: (m) => app.log.warn(m),
  });
  /** crew#1669: hidden and unknown chats answer the same 404 under auth: required.
   *  Local mode is unchanged. Sends the 404 and returns true when refused. */
  const refuseHiddenChat = (req: FastifyRequest, reply: FastifyReply, id: string): boolean => {
    if (security.authMode !== 'required') return false;
    if (chatHistory !== null && chatHistory.visibleTo(id, actorOf(req).id)) return false;
    void reply.code(404).send({ error: `no chat ${id} on this daemon` });
    return true;
  };

  // On unless the operator turns it off with `0`: a person asks for each opinion, nothing is sent on its own.
  const advisoryStore = process.env['WICKED_CHAT_ADVISORY_PREVIEW'] !== '0' && chatHistory !== null
    ? new ChatAdvisories(join(crewStateHome(), CHAT_ADVISORIES_FILENAME)) : null;
  if (advisoryStore !== null && chatHistory !== null) {
    registerChatAdvisories(app, {
      store: advisoryStore,
      actorOf,
      conversation: (actor, id) => {
        const state = chatHistory.stateOf(id);
        if (state === null || (security.authMode === 'required' && state.actorId !== actor.id)) return null;
        return {
          id: runtime.appsLineage?.rootOf(actor.id, id) ?? id,
          instance: state.instance,
          projectId: state.projectId,
          kind: chatScopes.get(id)?.kind ?? (state.projectId === null ? 'system' : 'project'),
        };
      },
      messages: (actor, id, instance) => {
        const state = chatHistory.stateOf(id);
        if (state?.instance !== instance || (security.authMode === 'required' && state.actorId !== actor.id)) return null;
        return chatHistory.messages(id);
      },
      artifact: async (actor, id, projectId, requested) => {
        const apps = runtime.apps;
        if (apps === undefined || projectId === null) return null;
        const members = runtime.appsLineage?.membersOf(actor.id, id) ?? new Set([id]);
        const associated = runtime.appsConversationApps?.list(actor.id, members) ?? [];
        const slug = requested?.slug ?? (associated.length === 1 ? associated[0]?.app : undefined);
        if (slug === undefined || !associated.some((entry) => entry.app === slug) || apps.projectOf(slug) !== projectId) return null;
        const version = requested?.version ?? (await apps.detail(slug)).head.version;
        const accepted = await apps.acceptedFiles(slug, version).catch(() => null);
        if (accepted === null) return null;
        const { name, pages } = accepted.files.spec;
        const layout = pages.slice(0, 10).map(({ id: pageId, title, components }) => ({
          pageId, title, components: components.slice(0, 10).map(({ id: component, type, title: componentTitle }) => ({ component, type, title: componentTitle })),
        }));
        return { kind: 'app', ref: `apps/${slug}`, version, text: JSON.stringify({ name, version, layout }) };
      },
      appVersion: (projectId, ref) => projectId === null ? undefined
        : runtime.apps?.list(projectId).find((entry) => 'apps/' + entry.slug === ref)?.head.version,
    });
  }

  const RigorProfileSchema = z.enum(['auto', 'low', 'medium', 'high']);
  // On unless the operator turns it off with `0`: a person chooses each change of helper.
  const leadChanges = process.env['WICKED_CHAT_SWITCH_PREVIEW'] !== '0' && chatHistory !== null
    ? new ChatLeadChanges(join(crewStateHome(), CHAT_LEAD_CHANGES_FILENAME)) : null;
  function leadOwner(req: FastifyRequest, id: string) {
    if (!CHAT_ID.test(id)) return null;
    const owner = actorOf(req);
    const state = chatHistory?.stateOf(id);
    return state == null || (security.authMode === 'required' && state.actorId !== owner.id) ? null : { owner, state };
  }

  if (leadChanges !== null) {
    const HandoffSchema = z.strictObject({ to: z.string().min(1).max(128), at: z.literal('next_safe').optional(), model: z.string().regex(chatModelId).nullable().optional() });
    const family = (key: string) => key.split(/[~#]/u, 1)[0]!;
    app.get(`${V}/rigor`, async () => ({ profiles: [], jobProfiles: addonSupportsRigorProfiles() ? RigorProfileSchema.options : [], chatModelClis: modelCatalogClis, modelCatalogClis, modelsAtOpen: false, handoff: { supported: true, modes: ['next_safe'] } }));
    app.get(`${V}/rigor/models/:seat`, async (req, reply) => {
      const { seat } = req.params as { seat: string };
      const candidate = rosterWithStanding().find((entry) => String(entry.key) === seat);
      if (candidate?.auth !== 'signed_in') return reply.code(404).send({ error: 'Sign in to this helper to read its models.' });
      const catalog = await readModelCatalog(seat)?.catch(() => null);
      return catalog ?? reply.code(503).send({ error: 'The helper did not return its model catalog.' });
    });
    app.get(`${V}/rigor/jobs/:id`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const owned = leadOwner(req, id);
      if (owned === null || !isHumanOperator(owned.owner)) return reply.code(404).send({ error: 'Conversation not found.' });
      return { leadChanges: leadChanges.list(owned.owner.id, id, owned.state.instance) };
    });
    app.post(`${V}/rigor/jobs/:id/handoff`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const refuse = (code: number, why: string) => reply.code(code).send({ state: 'refused', refused: { why } });
      const owned = leadOwner(req, id);
      if (owned === null || !isHumanOperator(owned.owner)) return refuse(404, 'Conversation not found.');
      const parsed = HandoffSchema.safeParse(req.body);
      if (!parsed.success) return refuse(400, 'Choose an available helper and model for the next turn.');
      const { to, model: requested } = parsed.data;
      const path = askPaths.get(id);
      const scope = chatScopes.get(id);
      if (path === undefined || scope === undefined) return refuse(409, 'Resume the conversation before changing its lead.');
      if (path.workflow !== undefined || !['none', 'system', 'project', 'repos'].includes(scope.kind)) return refuse(409, 'Lead changes are available in ordinary system, project and repository conversations.');
      if (path.runId !== undefined && path.pa === null) return refuse(409, 'Wait for the first answer before changing its lead.');
      if ((runtime.appsLineage?.rootOf(owned.owner.id, id) ?? id) !== id) return refuse(409, 'Open the original conversation before changing its lead.');
      if (chatTurns.inFlight(id) !== null) return refuse(409, 'Wait for the current answer to finish before changing lead.');
      const lease = askPaths.reserve(id);
      if (lease === null) return refuse(409, 'Wait for the current answer to finish before changing lead.');
      const currentSeat = path.pa;
      const runId = path.runId;
      try {
        const scoped = scope.kind === 'project' || scope.kind === 'repos';
        const admission = scope.kind === 'repos' && scope.repos.length === 1 ? 'path-bound' : 'path';
        const admit = () => rosterWithStanding().filter((seat) => seat.auth === 'signed_in'
          && chatSeatAdmission(seat as StandingSeat, seat.auth, scoped, admission).ok);
        const seat = admit().find((entry) => String(entry.key) === to);
        if (seat === undefined) return refuse(409, 'The selected helper is not available in this scope.');
        let model: string | null = null;
        if (typeof requested === 'string') {
          const catalog = await readModelCatalog(to)?.catch(() => null);
          model = catalog?.models.find((entry) => entry.id === requested || entry.alias === requested)?.id ?? null;
          if (model === null || chatModelInvocation(to, seat.headless_invocation, model, seat.seat_defaults?.model) === null) return refuse(409, 'The model is unavailable for this helper.');
        }
        const accept = async (): Promise<ReturnType<typeof refuse>> => {
          const checkpoint = runId === undefined ? null : await adapter.runView(runId);
          if (runId !== undefined && (checkpoint == null || !isLeadChangeCheckpoint(checkpoint, path))) return refuse(409, 'Wait for the current answer to finish before changing lead.');
          if (askPaths.get(id) !== path || leadOwner(req, id)?.state.instance !== owned.state.instance || chatScopes.get(id) !== scope) {
            return refuse(409, 'The conversation changed while Crew was preparing the handoff.');
          }
          const eligible = admit();
          const selected = eligible.find((entry) => String(entry.key) === to);
          if (selected === undefined || (model !== null && chatModelInvocation(to, selected.headless_invocation, model, selected.seat_defaults?.model) === null)) return refuse(409, 'The selected helper is no longer available.');
          const prior = leadChanges.list(owned.owner.id, id, owned.state.instance);
          const lastChange = prior.at(-1);
          const previous = lastChange?.to;
          if (model !== null && lastChange?.runId === runId && previous?.seat === to && previous.model === model
              && checkpoint?.session.status === 'failed'
              && checkpoint.units.some((unit) => unit.denial_reason?.includes('model_not_in_accessible_catalog'))) {
            return refuse(409, 'This account rejected that model on the last answer. Choose another model or the CLI default.');
          }
          const from = previous?.seat === currentSeat ? previous : { seat: currentSeat, model: null, modelSource: 'unknown' as const };
          const target: LeadAssignment = { seat: to, model, modelSource: model === null ? 'unknown' : 'explicit_pin' };
          if (from.seat === target.seat && from.model === target.model) return reply.send({ state: 'done', conversationId: id, lead: to, new_chat: null });
          const associated = runtime.appsConversationApps?.list(owned.owner.id, new Set([id])) ?? [];
          const builders = associated.flatMap(({ app: slug }) => runtime.apps?.receiptList(slug).flatMap((receipt) =>
            receipt.acceptance?.builder ?? receipt.review?.builder ?? []) ?? []);
          const partiesAfter = [...new Set(builders)];
          const seatsRemainingIndependent = eligible.map((entry) => String(entry.key)).filter((key) =>
            family(key) !== family(to) && !partiesAfter.some((builder) => family(builder) === family(key)));
          const records = chatHistory?.messages(id) ?? [];
          const { messages } = await ownedConversation(records, id, scope.projectId ?? null);
          if (chatHistory?.stateOf(id)?.instance !== owned.state.instance) {
            return refuse(409, 'The conversation changed while reading the last answer. Choose the helper again.');
          }
          const packet = buildPacket({
            chatId: id, scopeStatement: JSON.stringify({ kind: scope.kind, project: scope.projectId ?? null, repositories: scope.repos.map((repo) => repo.id) }), messages,
            openItems: [], plan: '', workState: 'This selects the helper for the conversation. Existing jobs, their assigned workers and approvals stay on their existing run.', gateHistory: [], rules: [],
            evidenceIndex: associated.flatMap(({ app: slug, runs }) => runs.map(({ runId: run }) => `${slug}: ${run}`)),
            constraints: { profile: 'effective policy', level: 'unchanged', parties: partiesAfter, barred_as_reviewers: partiesAfter, from: currentSeat ?? 'unassigned', to },
            attachments: chatAttachments.list(id).map(({ id: attachmentId, name, sha256 }) => JSON.stringify({ attachmentId, name, sha256 })),
            assignments: prior.slice(-12).map(({ id: changeId, to: assignment, runId: run }) => JSON.stringify({ changeId, ...assignment, run })),
          });
          if (packet.bytes > PACKET_MAX_BYTES) return refuse(409, 'The handoff exceeds the context budget.');
          const change = leadChanges.append(owned.owner.id, owned.state.instance, {
            conversationId: id, checkpoint: runId === undefined ? 'before-answer' : `${runId}:${path.steps.at(-1) ?? 'answer'}`,
            from, to: target, partiesAfter, seatsRemainingIndependent,
          }, packet);
          askPaths.changeLead(id, lease, selected as unknown as GovernanceSeatInput);
          chatHistory?.setCli(id, to);
          audit.record('chat.lead.changed', owned.owner, { ...(runId === undefined ? {} : { runId }), detail: { ...change } });
          if (runId !== undefined && checkpoint?.session.status === 'awaiting_human') {
            await adapter.cancelRun(runId).catch((err: unknown) => req.log.warn(`could not retire completed ask path ${runId}: ${message(err)}`));
          }
          return reply.send({ state: 'done', conversationId: id, lead: to, new_chat: null, leadChange: change });
        };
        return await (runId === undefined ? accept() : decideExclusively(runId, accept));
      } finally {
        askPaths.release(id, lease);
      }
    });
  }

  // F-RECON-017: a message sent while a targeted seat is still answering the previous one is
  // REFUSED, not queued. The engine queues silently (the worker gets the text the instant the
  // previous turn's final block lands) and its reply frames carry no message correlation, so the
  // recon saw Q2's reply render under Q3's bubble. The daemon's own turn index (`chat-turns.ts`)
  // is the record: 409 `turn_in_flight` names the turn and the busy seats — a send that targets
  // only IDLE seats passes (a stalled seat never blocks a follow-up to the one that answered) —
  // and the 202 returns the `turnId` the reply frames are stamped with (`turn_id`) on `/ws`.
  // POST /chats/:id/resume: a closed chat (the daemon restarted) comes back under its own id, history and lead seat.
  const chatResumes = new Map<string, symbol>();
  // Chats whose in-flight resume came from a legacy entry: the open route writes the flag in the SAME write as the reopen.
  const legacyResumes = new Set<string>();
  const resumeSecret = randomUUID();
  app.post(`${V}/chats/:id/resume`, { config: { manifest: { responseType: 'ChatResumeResponse', statusCodes: [200, 400, 403, 404, 409, 501] } } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const actor = actorOf(req);
    if (!isHumanOperator(actor)) return reply.code(403).send({ code: 'human_only', error: `only a person resumes a chat (you are ${actor.kind}/${actor.trust}). Nothing was opened.` });
    if (chatHistory === null) return reply.code(501).send({ error: 'this daemon keeps no chat history, so a closed chat cannot be resumed' });
    if (refuseHiddenChat(req, reply, id)) return reply;
    if (!chatHistory.has(id)) return reply.code(404).send({ error: `no chat ${id} on this daemon` });
    if (askPaths.get(id) !== undefined || chatScopes.get(id) !== undefined) return reply.code(409).send({ code: 'already_open', error: `chat ${id} is already open: send to it as usual`, chatId: id });
    // ONE resume of a chat at a time: the loser is told the chat is being resumed; only the owner of the flag ever clears it.
    if (chatResumes.has(id)) return reply.code(409).send({ code: 'already_open', error: `chat ${id} is being resumed right now: wait for it, then send to it as usual`, chatId: id });
    const token = Symbol(id);
    chatResumes.set(id, token);
    try {
    // An entry still stored open that this daemon does not hold belongs to a previous process: fold it closed (its transcript kept) first.
    if (chatHistory.stateOf(id)?.status === 'open') chatHistory.closed(id, 'restart_orphan');
    const info = chatHistory.resumeInfoOf(id)!;
    if (chatHistory.stateOf(id)?.status !== 'closed') return reply.code(409).send({ code: 'not_closed', error: `chat ${id} is not a closed chat`, chatId: id });
    // The CURRENT lead (the entry's answering CLI, kept up to date) wins over the one the chat was first opened with.
    const lead = info.cli ?? info.opening?.primary;
    if (lead === null || lead === undefined) return reply.code(409).send({ code: 'lead_seat_unknown', error: `chat ${id} was opened without a recorded lead seat, so crew cannot resume it on the same one; open a new chat`, chatId: id });
    // A resume is never BROADER than the chat was. With the stored opening, that is its scope. A legacy entry (no opening) stored only
    // its project: that project's read scope is the original exactly when the project holds no repositories (nothing narrower could
    // have been named); a project with repositories, an unreadable project, or no project at all cannot be proven: refused.
    const o = info.opening;
    let scopeFields: Record<string, unknown>;
    // A chat resumed once from a legacy entry stays legacy: its scope is proven again at EVERY resume (a project that has gained
    // repositories since would otherwise broaden the chat).
    const legacy = o === null || o.legacy === true;
    if (!legacy && o !== null) {
      scopeFields = { ...(o.scopeKind !== undefined ? { scopeKind: o.scopeKind } : {}), ...(o.projectId !== undefined ? { projectId: o.projectId } : {}), ...(o.repoRefs !== undefined && o.repoRefs.length > 0 ? { repoRefs: o.repoRefs } : {}) };
    } else {
      const unrecoverable = (why: string) => reply.code(409).send({ code: 'opening_unrecoverable', error: `chat ${id} was opened before crew recorded its scope, and ${why}, so crew will not guess a scope (it would be broader than the chat was): open a new chat; nothing was opened`, chatId: id });
      if (info.projectId === null) return unrecoverable('it names no project');
      let repoMembers: number;
      try {
        repoMembers = (await adapter.projectMembers(info.projectId)).filter((m) => m.member_kind === 'crew.repo').length;
      } catch {
        return unrecoverable(`project ${info.projectId} cannot be read now`);
      }
      if (repoMembers > 0) return unrecoverable(`project ${info.projectId} holds ${repoMembers} repositor${repoMembers === 1 ? 'y' : 'ies'} and the chat's own selection of them was not recorded`);
      scopeFields = { scopeKind: 'project', projectId: info.projectId };
    }
    const body = { chatId: id, primary: lead, clis: [lead], ...scopeFields };
    const carry: Record<string, string> = {};
    for (const h of ['authorization', 'cookie', 'origin', 'host']) {
      const v = req.headers[h];
      if (typeof v === 'string') carry[h] = v;
    }
    // The internal marker (a per-process secret no client has) is what tells the open route this call is OUR resume, not another
    // client's open of the same id.
    if (legacy) legacyResumes.add(id);
    const res = await app.inject({ method: 'POST', url: `${V}/chats`, headers: { ...carry, 'x-crew-internal-resume': resumeSecret }, payload: body });
    if (res.statusCode !== 201 && res.statusCode !== 200) {
      let reason: { error?: string; refused?: unknown } = {};
      try {
        reason = JSON.parse(res.body) as typeof reason;
      } catch {
        /* the body is not JSON: the status speaks */
      }
      // A refusal that is about the SEATS (none can take a turn, or the lead is not eligible) is the lead seat being unavailable; any
      // other refusal (an archived project, a scope that no longer resolves) is said as it is, never relabelled.
      const seatless = Array.isArray(reason.refused) || (res.statusCode === 400 && /primary names a seat/.test(res.body));
      if (seatless) return reply.code(409).send({ code: 'lead_seat_unavailable', seat: lead, error: `${lead} is not available now (signed out, disabled or benched): sign it in and resume again. Crew will not switch the seat or model for you; nothing was opened.`, chatId: id });
      return reply.code(res.statusCode === 400 || res.statusCode === 404 || res.statusCode === 409 ? 409 : res.statusCode).send({ code: 'resume_refused', error: `chat ${id} could not be reopened: ${reason.error ?? `the open answered ${res.statusCode}`}. Nothing was opened.`, chatId: id });
    }
    const at = Date.now();
    const receipt = { by: actor.id, from: { status: 'closed' as const, closedAt: info.closedAt }, to: { status: 'open' as const, lead } };
    try {
      chatTranscripts?.appendTransportResumed(id, receipt);
    } catch (err) {
      req.log.warn({ chatId: id }, `the resume receipt was not written: ${message(err)}`);
    }
    await chatProposals.reopenResumedRetry(id).catch((err: unknown) => {
      req.log.warn({ chatId: id }, `the resumed retry was not refreshed: ${message(err)}`);
    });
    audit.record('chat.resumed', actor, { detail: { chat: id, lead } });
    let scope: unknown = null;
    try {
      scope = (JSON.parse(res.body) as { scope?: unknown }).scope ?? null;
    } catch {
      scope = null;
    }
    return { chatId: id, lead, scope, resumed: { at, ...receipt } };
    } finally {
      if (chatResumes.get(id) === token) {
        chatResumes.delete(id);
        legacyResumes.delete(id);
      }
    }
  });

  app.post(`${V}/chats/:id/messages`, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (refuseHiddenChat(req, reply, id)) return reply;
    const parsed = ChatMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    // DES-ASK-TEAM-CHAT-001 §3, §5.1 (ASK-C1): the first message of a chat LAUNCHES one team path
    // — a user-composed plan of one `understand` step with its gate raised to the turn gate, one
    // reviewer asked for, the eligible roster as `clis`, the operator's choice as `primary`; every
    // later message CONTINUES the same path: `propose_plan(answer-N)` then `confirm_gate(Approve)`
    // at the turn gate the previous answer paused on. Nothing is fanned out: the PA is the one
    // voice, helpers talk to the PA, the reviewer raises quiet findings — all on the bus.
    const openedPath = askPaths.get(id);
    if (openedPath === undefined) {
      return reply.code(409).send({ code: 'chat_not_open', error: `chat '${id}' is not open on this daemon — ${chatHistory?.has(id) === true ? `it was closed (a daemon restart ends a chat's transport, not its history): resume it with POST /chats/${id}/resume` : 'open it first (POST /chats)'}` });
    }
    const path = openedPath;
    if (path.eligible.length === 0) {
      return reply.code(409).send({ error: `chat '${id}' has no eligible seat — sign a seat in and re-seat it (POST /chats/:id/seats)` });
    }
    const text = parsed.data.text;
    // DES-CHAT-ARTIFACTS-001 §5.1 (A1): the per-turn block reads crew's records (documents, runs) for the chat's own
    // person. Another actor's send under `auth: required` is refused 404 above. An agent, system or plugin actor's
    // `context` is refused before anything is reserved or read; without `context` their send carries no block.
    const msgContext = parsed.data.context;
    const sender = actorOf(req);
    const ownsChat = chatHistory === null || chatHistory.visibleTo(id, security.authMode === 'required' ? sender.id : null);
    const contextAllowed = sender.kind === 'human' && ownsChat;
    if (msgContext !== undefined && !contextAllowed) {
      return reply.code(403).send({
        code: 'chat_context_refused',
        error: sender.kind !== 'human'
          ? `only a person can send what they are looking at with a chat message (you are a ${sender.kind} actor). Nothing was sent.`
          : `chat '${id}' was opened by someone else; only its owner can send what they are looking at into it. Nothing was sent.`,
      });
    }
    // DES-SYSTEM-CHAT: the attachments this message carries — every id this chat's, within the caps,
    // refused before anything is reserved or sent.
    let attached: Array<ChatAttachment & { path: string }> = [];
    if (parsed.data.attachments !== undefined && parsed.data.attachments.length > 0) {
      try {
        attached = chatAttachments.resolve(id, parsed.data.attachments);
      } catch (err) {
        if (err instanceof AttachmentError) return reply.code(err.status).send(err.body());
        throw err;
      }
    }
    // What the seats receive: the operator's words, then the attachments block (paths + text).
    let seatText = text;
    let scope = chatScopes.get(id);
    const storedScope = scope;
    const leadSeat = path.pa ?? path.primary ?? (path.eligible.length === 1 ? path.eligible[0] : undefined);
    const googleTextOnly = leadSeat === 'agy'
      && rosterWithStanding().some((seat) => seat.key === 'agy' && seat['managed_google_text_only'] === true);
    if (googleTextOnly && ((scope !== undefined && scope.kind !== 'none' && scope.kind !== 'system')
      || path.workflow !== undefined || attached.length > 0 || msgContext !== undefined)) {
      return reply.code(409).send({
        code: 'native_agy_text_only',
        error: 'The managed Antigravity Google profile can answer text-only chats without workspace access. Choose another helper for this turn.',
      });
    }
    // The command uses a single read-only workflow step. It does not change the
    // chat's stored workflow, so ordinary follow-ups keep their original scope.
    const brief = workflowBrief(text);
    const infra = infrastructureBrief(text) ?? (path.workflow?.name === INFRASTRUCTURE
      ? { provider: 'kubernetes', question: text } : null);
    let selectedGuide: ResolvedGuide | undefined;
    if (infra && !contextAllowed) {
      return reply.code(403).send({ error: 'Only the owner of this conversation can request infrastructure guidance.' });
    }
    if (infra && (googleTextOnly || (path.workflow && path.workflow.name !== INFRASTRUCTURE))) {
      return reply.code(409).send({ error: 'Use a regular conversation with a workspace helper to plan infrastructure.' });
    }
    if (brief !== null && !contextAllowed) {
      return reply.code(403).send({ error: 'Only the owner of this conversation can request a workflow draft.' });
    }
    if (brief === '') {
      return reply.code(400).send({ error: 'Describe what the workflow should do after /workflow.' });
    }
    if (brief !== null && (googleTextOnly || (path.workflow && path.workflow.name !== WORKFLOW_AUTHOR))) {
      return reply.code(409).send({ error: 'Open an ordinary conversation with a workspace helper to design a workflow.' });
    }
    let turnWorkflow = path.workflow;
    const turnStep = (id: string, instructions: string, budget: number) => ({
      ...chatTurnStep(id, instructions, turnWorkflow, budget),
      ...(googleTextOnly ? { answer_only: true } : {}),
    });
    let engine = chatScopes.engineOf(id);
    let voice: string[] = [];
    let audience: string[] = [];
    // crew#641/#650 re-stated for a path: ONE eligible seat means no distinct reviewer and no
    // helper — said on every turn (the engine's `member.joined{seat:null}` says it on the bus).
    const singleSeat202 =
      path.eligible.length === 1
        ? { singleSeat: singleSeatDisclosure(path.eligible[0]!, chatScopes.refusedOf(id), 'turn') }
        : {};
    // F6: a message while the PA is still answering — the previous turn has no reply yet (the
    // run may already wait at its gate while the relay's reply is a bus poll away; codex on #810
    // r1, 3) — is refused: nothing is sent, the composer keeps the draft.
    const pendingTurn = chatTurns.inFlight(id);
    if (pendingTurn !== null) {
      return reply.code(409).send(turnInFlightBody(id, pendingTurn, 'Nothing was sent.'));
    }
    // One message at a time per chat, on this daemon: the reservation covers the launch, and a
    // continuation's status read → proposal → approval (two continuations racing would both
    // read `awaiting_human` and both hold an edit; the second's approval then fails).
    const lease = askPaths.reserve(id);
    if (lease === null) {
      return reply.code(409).send({
        code: 'turn_in_flight' as const,
        error: `${path.pa ?? 'the primary agent'} is still answering the previous message in this chat — wait for the reply. Nothing was sent.`,
        chatId: id,
        ...(path.runId !== undefined ? { runId: path.runId } : {}),
      });
    }
    // One budget governs the engine step, the turn's lost-reply window and the decision recorder.
    let turnBudgetSecs = chatTurnBudgetSecs();
    // crew#826: the turn lives as long as its answer step may (`budget_secs`), not 3× the pool knob.
    let turn: ReturnType<ChatTurnIndex['begin']> = null;
    let turnId: string = randomUUID();
    // A1: what this turn's seats were given beside the words (recorded with the turn).
    let turnBinding: ChatContextBinding | null = null;
    // What an ACCEPTED message records — the engine has it, so a persistence failure here is
    // logged, never a retraction of a turn that is already being answered (codex on #808 r2, 9).
    const persistAccepted = (preface: string | null, answer: { runId: string; stepId: string }, after: () => void): void => {
      try {
        // DES-CATALOG-002 §4.6: the client's declaration takes effect with an ACCEPTED message only (a refused one, a
        // second tab's 409, never changes how a turn in flight is read; codex r2 on Lane D).
        if (parsed.data.accepts !== undefined) {
          chatAccepts.set(id, parsed.data.accepts.includes('job'));
          chatAcceptsOnboard.set(id, parsed.data.accepts.includes('onboard'));
          chatAcceptsCut.set(id, parsed.data.accepts.includes('cut'));
        }
        after();
        const selection = selectedGuide?.guide;
        const guide = selection && {
          name: selection.name, provider: selection.provider, label: selection.label,
          generation: selection.generation, sha256: selection.sha256,
        };
        if (preface !== null) chatTranscripts?.appendSystem(id, turnId, preface);
        chatTranscripts?.appendUser(id, turnId, text, voice, attached.map(attachmentWire), contextAllowed,
          guide ? { ...answer, guide } : answer);
        if (guide) {
          audit.record('chat.guidance.selected', actorOf(req), {
            runId: answer.runId,
            detail: { chatId: id, turnId, runId: answer.runId, stepId: answer.stepId, capability: INFRASTRUCTURE, ...guide },
          });
        }
        if (turnBinding !== null) chatTranscripts?.appendContext(id, turnId, turnBinding);
        // DES-CATALOG-002 §4.6: the person's message holds the chat's open job proposal while its seat turn may revise
        // it (Go waits: 409 `proposal_revising`), written under the lock Go takes.
        if (contextAllowed) void chatProposals.holdForMessage(id, turnId).catch((err: unknown) => req.log.warn(`[proposals] chat ${id}: the hold for turn ${turnId} could not be written: ${message(err)}`));
        // The recorder's audience is the turn's AS THE TURN INDEX HOLDS IT NOW: the eligible roster
        // for a random pick, or the PA the relay narrowed it to during the engine awaits above
        // (`path.started` / `path.repicked` may land before this record exists — ASK-C2, codex on
        // #810 r2, 3).
        const settled = chatTurns.turnsOf(id).find((t) => t.turnId === turnId)?.seats;
        const pa = askPaths.get(id)?.pa ?? null;
        chatRecorder?.noteSend(
          id,
          turnId,
          actorOf(req),
          text,
          // The turn index's voice; a turn already ended by an early reply names none, so the
          // path's PA stands in; the reserved audience last.
          settled !== undefined && settled.length > 0 ? settled : pa !== null ? [pa] : audience,
          turnBudgetSecs,
          chatHistory?.stateOf(id)?.instance,
        );
      } catch (err) {
        app.log.warn(`chat ${id}: turn ${turnId} was accepted by the engine but not fully recorded: ${message(err)}`);
      }
    };
    // DC-S7: the rules the chat's seats were told about ride the step's instructions, as the
    // preface rode a pool send; told only once the send is accepted (`commit`).
    // crew#1155: the installed MCP tools and the one command that reaches them (the broker), read
    // per turn so a server installed or disabled since the last turn is reflected.
    let mcpTools: string | null = null;
    // DES-KNOWLEDGE-DATA-001 §8.1: the live sources the chat's project may use (structure, switches, commands).
    let knowledgeBlock: string | null = null;
    // crew#2100: the approved learnings for the chat's scope, as a run's brief carries them (src/learnings/recall.ts).
    let learningsBlock: string | null = null;
    const withPreface = (preface: string | null, conversation: string | null = null): string => {
      const body = [mcpTools, knowledgeBlock, learningsBlock, conversation, seatText].filter((x): x is string => x !== null).join('\n\n');
      return preface !== null ? `${preface}\n\n${body}` : body;
    };
    try {
      if (brief !== null || infra !== null) {
        const [presets, guides] = await Promise.all([
          typeof adapter.listPresets === 'function' ? adapter.listPresets() : [],
          infra ? capabilityGuides(runtime.skills, INFRASTRUCTURE) : null,
        ]);
        const resolved = resolveChatWorkflow(infra ? INFRASTRUCTURE : WORKFLOW_AUTHOR, presets);
        if (!resolved.ok) {
          askPaths.release(id, lease);
          return reply.code(resolved.status).send({ error: resolved.error });
        }
        turnWorkflow = resolved.workflow;
        if (infra) {
          selectedGuide = guides?.choices.find((x) => x.guide.provider === infra.provider);
          if (!selectedGuide) {
            askPaths.release(id, lease);
            return reply.code(409).send({
              error: 'That setup guide is unavailable. Check enabled, published skills or open Seats to set up a runtime.',
            });
          }
          if (!infra.question) {
            askPaths.release(id, lease);
            return reply.code(400).send({ error: 'Describe what you want to set up or check with this guide.' });
          }
          seatText = infra.question;
          turnWorkflow = withGuidance(resolved.workflow, selectedGuide);
        }
      }
      const rules = (await considerations.inForceFor(scope?.projectId ?? null)).rules;
      mcpTools = await chatMcpToolsFor(runtime.mcp);
      knowledgeBlock = await chatKnowledgeFor(runtime.dataGate, scope?.projectId ?? null, (scope?.repos ?? []).map((r) => r.id));
      // crew#1020: a project/everything chat must see repos attached since open. Admission was
      // under this scope KIND and the kind stays the same, so do not re-run seat admission.
      const scopeRequest = chatScopes.requestOf(id);
      if (scope !== undefined && (scope.kind === 'project' || scope.kind === 'everything') && scopeRequest !== undefined) {
        try {
          if (scopeRequest.projectId !== undefined && await adapter.projectGet(scopeRequest.projectId) === null) {
            throw new Error(`Project ${scopeRequest.projectId} not found`);
          }
          const resolution = await resolveScope(scopeRequest, req);
          if (!resolution.ok) throw new Error(resolution.error);
          // Retain this chat's scratch root even if the resolver's defaults change (crew#1020).
          // Resolve only: a refused message must leave the stored scope, executing seats' files
          // and transcript roots untouched. Publish after every refusal check, just before send.
          engine = { ...resolution.engine, cwd: scope.cwd };
          scope = { ...resolution.scope, cwd: scope.cwd };
        } catch (err) {
          req.log.warn({ chatId: id }, `chat scope refresh failed; keeping stored scope: ${message(err)}`);
        }
      }
      // Read after the refresh, so a repo attached since open counts. Best-effort, as at launch: an unreadable store
      // sends the message without them.
      if (runtime.chatLearnings !== undefined) {
        try {
          learningsBlock = await runtime.chatLearnings(text, (scope?.repos ?? []).map((r) => r.id), scope?.projectId ?? null);
        } catch (err) {
          req.log.warn({ chatId: id }, `[learnings] the memory store could not be read; sending without approved learnings: ${message(err)}`);
        }
      }
      if (askPaths.get(id)?.generation !== lease) {
        return reply.code(409).send({ error: `chat '${id}' was closed while the message was in flight; nothing was sent` });
      }
      if (path.runId !== undefined) {
        const view = await adapter.runView(path.runId);
        if (view === undefined) {
          askPaths.release(id, lease);
          return reply.code(409).send({ error: `chat '${id}': its path ${path.runId} is gone — open a new chat` });
        }
        const status = String(view.session.status);
        if (status !== 'awaiting_human') {
          askPaths.release(id, lease);
          const who = path.pa ?? 'the primary agent';
          return reply.code(409).send({
            code: 'turn_in_flight' as const,
            error:
              status === 'executing' || status === 'running'
                ? `${who} is still answering the previous message in this chat — wait for the reply. Nothing was sent.`
                : `chat '${id}': its path ${path.runId} is ${status}, not waiting for your turn — nothing was sent`,
            chatId: id,
            runId: path.runId,
            status,
          });
        }
        // The status read awaited: the chat may have been closed (and its id reopened) meanwhile —
        // nothing of this message may land on the newcomer (codex on #808 r3, 2).
        if (askPaths.get(id)?.generation !== lease) {
          return reply.code(409).send({ error: `chat '${id}' was closed while the message was in flight; nothing was sent` });
        }
      }
      const codeGraphDb = engine?.codeGraphDb ?? null;
      // A set: two registrations of one checkout are one root (codex r1).
      const readRoots = [...new Set(engine?.readRoots ?? [])].sort();
      // Only project scopes refresh a project graph; fixed repo scopes may use the engine's
      // own repo graph instead of input.projectGraph, and everything scopes have no graph.
      // crew#1034: nor can a run acquire a READ ROOT after launch (the engine fixes its read
      // boundary then), so a repository attached or registered since is refused here, at once, with
      // the sentence — never accepted into a run whose boundary refuses every read of it.
      const graphChanged = scope?.kind === 'project' && codeGraphDb !== path.launchGraphBinding;
      const rootsChanged = path.launchReadRoots !== undefined && JSON.stringify(readRoots) !== JSON.stringify(path.launchReadRoots);
      if (path.runId !== undefined && (graphChanged || rootsChanged)) {
        askPaths.release(id, lease);
        return reply.code(409).send({
          code: 'chat_scope_changed',
          error: scope?.kind === 'repos'
            ? `This chat's repository was picked for its job after the conversation started, so its answers can't read it. Start a new chat on ${scope.repos[0]!.name} to ask about it; the job stays in this chat.`
            : `This chat's repositories or their code graph changed since it started (${scope?.repos.length ?? 0} now in scope). Start a new chat to read them — this one keeps its original scope.`,
        });
      }
      const pending = await considerations.pendingPreface(id, { inForce: rules });
      // A7: a seat is told it can propose a studio theme only when this message carried the tab's appearance (a client
      // that can preview and apply one sends it).
      // crew-0182: this message's own onboard declaration (the chat's stored one changes once the message is accepted).
      const themeClient = { appearance: msgContext?.appearance !== undefined, onboard: parsed.data.accepts !== undefined ? parsed.data.accepts.includes('onboard') : chatAcceptsOnboard.get(id) === true, cut: parsed.data.accepts !== undefined ? parsed.data.accepts.includes('cut') : chatAcceptsCut.get(id) === true };
      // DES-CATALOG-002 §2.3, §4.6: the per-message job lines (the chat catalog digest, the open proposal, the held plan),
      // read here, before the last check (no await after it). Never in an analysis.
      // The declaration this message's instructions are written for: its own, else the chat's (applied to the chat only
      // once the message is accepted; the reply to this turn is read the same way, codex r3).
      const turnAccepts = turnWorkflow === undefined
        && (parsed.data.accepts !== undefined ? parsed.data.accepts.includes('job') : chatAccepts.get(id) === true);
      const jobTurn = turnWorkflow === undefined ? await chatProposals.jobTurn(id, turnAccepts).catch(() => null) : null;
      // DES-CHAT-ARTIFACTS-001 §5.1 (A1): the turn's block — scope checked before anything is read or copied; the
      // copies and briefs land in the scratch root's `open/` and `context/`, read roots of the chat's run.
      // Built in memory here (it awaits); its files are written only after the last check below, with no await between.
      let contextBlock = '';
      let publishContext: () => void = () => undefined;
      if (scope !== undefined && contextAllowed) {
        try {
          const built = await buildTurnContext(
            {
              chatId: id,
              scratchRoot: scope.cwd,
              projectId: scope.projectId ?? null,
              text,
              context: msgContext,
              records: chatTranscripts?.read(id) ?? [],
              attachmentIds: chatAttachments.list(id).map((a) => a.id),
              // This message's own declaration, else the chat's (the reply to this turn is resolved the same way).
              acceptsCut: chatArtifactFlags.cut === true && (parsed.data.accepts !== undefined ? parsed.data.accepts.includes('cut') : chatAcceptsCut.get(id) === true),
            },
            // The sender sees no other opener's plain chat run (a brief of it by id would copy its question).
            { ...chatContextDeps, runs: async () => (await chatContextDeps.runs()).filter((v) => !runHiddenFrom(req, v.session.id)) },
          );
          contextBlock = built.block;
          turnBinding = built.binding;
          publishContext = built.publish;
        } catch (err) {
          askPaths.release(id, lease);
          return reply.code(500).send({ error: `could not prepare what this message is about: ${message(err)}. Nothing was sent.` });
        }
      }
      // crew#1412: each repository's requirements map, read for this message (never fails the turn; published below).
      const requirementsBuilt = scope !== undefined
        ? await buildRequirementsMaps(scope, { listRepos: () => adapter.listRepos(), reader: adapter }).catch(() => [])
        : [];
      // crew-0182: the daemon's projects and repositories for this message (a failed read names none; never fails the turn).
      const daemonGrounding = turnWorkflow === undefined ? await readDaemonGrounding(id, parsed.data.accepts) : undefined;
      // The last await before delivery may also have closed/reopened the chat. From this check
      // through publication and the send there is no await, so no executing turn's files change.
      if (askPaths.get(id)?.generation !== lease || chatScopes.get(id) !== storedScope) {
        return reply.code(409).send({ error: `chat '${id}' was closed while the message was in flight; nothing was sent` });
      }
      if (storedScope !== undefined && scope !== undefined && engine !== undefined &&
        (JSON.stringify(scope) !== JSON.stringify(storedScope) || JSON.stringify(engine) !== JSON.stringify(chatScopes.engineOf(id)))) {
        prepareChatScratch(id, scope, rules, { analysis: path.workflow !== undefined, make: chatProposals.digest(id, turnAccepts, themeClient), ...voiceFor(scope.projectId) });
        if (chatScopes.refresh(id, storedScope, scope, engine)) {
          chatTranscripts?.registerRoots(id, scope.repos.map((r) => ({ absRoot: resolve(r.rootPath), name: r.name })));
        }
      }
      // DES-SYSTEM-CHAT: stage the attachments read-only in the chat's scratch root (a read root of
      // its run since launch) and list them in the turn's instructions.
      // A container mounts the real path, so its prompt and its read root must use the same spelling.
      const attachRoot = scope !== undefined ? join(seatPathOf(scope.cwd), 'attachments') : null;
      if (attached.length > 0) {
        if (attachRoot === null) {
          askPaths.release(id, lease);
          return reply.code(409).send({ error: `chat '${id}' has no scratch root to hand its attachments to the seat; nothing was sent` });
        }
        try {
          seatText = `${seatText}\n${attachmentsBlock(stageForSeat(attached, attachRoot))}`;
        } catch (err) {
          askPaths.release(id, lease);
          return reply.code(500).send({ error: `could not stage the attachments for the seat: ${message(err)}` });
        }
      }
      // A1: the copies and briefs land now — after the last await and the generation check, before the send — and the
      // block rides after the person's words (and their files), labelled as data.
      if (contextBlock !== '') {
        try {
          publishContext();
        } catch (err) {
          askPaths.release(id, lease);
          return reply.code(500).send({ error: `could not hand the seat what this message is about: ${message(err)}. Nothing was sent.` });
        }
        seatText = `${seatText}\n\n${contextBlock}`;
      }
      // A2: the per-message digest of what the chat can make now (advertised operations only; never in an analysis).
      const makeDigest = turnWorkflow === undefined ? chatMakeDigest(chatProposals.digest(id, turnAccepts, themeClient)) : '';
      // DES-CATALOG-002 §2.3: with job cards, the make digest rides INSIDE the job block, under its one 2 KB budget.
      if (jobTurn !== null && jobTurn.mode === 'cards') {
        seatText = `${seatText}\n\n${chatJobTurnLines(jobTurn.mode, { ...jobTurn.context, preface: makeDigest })}`;
      } else if (makeDigest !== '') {
        // An older client's message is today's (its statement lists the job commands).
        seatText = `${seatText}\n\n${makeDigest}`;
      }
      const ownedLead = leadChanges === null ? null : leadOwner(req, id);
      const leadChange = ownedLead === null ? undefined : leadChanges?.latest(ownedLead.owner.id, id, ownedLead.state.instance);
      const localAnswerSeats = isContainerSeatFloor() ? rosterWithStanding().filter((seat) => {
        const key = String(seat.key);
        if (leadSeat === undefined ? !path.eligible.includes(key) : leadSeat !== key) return false;
        const selected = leadChange?.change.to.seat === key ? leadChange.change.to.model : null;
        if (selected === null) return localModelDefault(key.split(/[~#]/u, 1)[0]!) !== undefined || seat['local_only'] === true;
        const local = seat['local_models'];
        return Array.isArray(local) && local.includes(selected);
      }).map((seat) => String(seat.key)) : [];
      turnBudgetSecs = chatTurnBudgetSecs(process.env, localAnswerSeats.length > 0);
      voice = path.pa !== null ? [path.pa] : [];
      // A random pick reserves every eligible seat until the relay names the PA.
      audience = voice.length > 0 ? voice : path.eligible;
      turn = chatTurns.begin(id, audience, text, turnBudgetSecs, localAnswerSeats);
      turnId = turn?.turnId ?? turnId;
      chatProposals.noteTurnAccepts(id, turnId, turnAccepts);
      // A repo-bound path can deliver; project and multi-repo scopes remain read-only asks. A workflow
      // chat (crew#1157) never delivers: it is bound to its repository read-only, with no deliver.
      const repoRef = scope?.kind === 'repos' && scope.repos.length === 1 ? scope.repos[0]!.id : undefined;
      const delivers = repoRef !== undefined && turnWorkflow === undefined;
      // A2: the per-message digest of what the chat can make now (advertised operations only).
      // crew#1412: written after the last await and the generation check; a map that cannot be written says so.
      const requirementsMaps = scope !== undefined ? publishRequirementsMaps(scope.cwd, requirementsBuilt) : [];
      const statementOpts = { analysis: turnWorkflow !== undefined, make: chatProposals.digest(id, turnAccepts, themeClient), requirementsMaps, ...voiceFor(scope?.projectId), ...(isContainerSeatFloor() && repoRef !== undefined ? { containerFloor: true, runRepoId: repoRef, ...(scope !== undefined ? { scratchRoot: seatPathOf(scope.cwd) } : {}) } : {}), ...(daemonGrounding !== undefined ? { daemon: daemonGrounding } : {}) };
      const projectId = scope?.projectId;
      if (path.runId === undefined) {
        const stepId = 'answer-1';
        const generation = path.generation;
        const available = rosterWithStanding()
          .filter((seat) => path.eligible.includes(String(seat.key))
            && (seat['managed_google_text_only'] !== true || googleTextOnly));
        const change = leadChange;
        const selected = change === undefined ? undefined : available.find((seat) => String(seat.key) === change.change.to.seat && seat.auth === 'signed_in');
        const model = change?.change.to.model ?? null;
        const invocation = selected === undefined || model === null ? null : chatModelInvocation(String(selected.key), selected.headless_invocation, model, selected.seat_defaults?.model);
        if (change !== undefined && (selected === undefined || (model !== null && invocation === null) || path.primary !== change.change.to.seat)) {
          askPaths.release(id, lease);
          if (turn !== null) chatTurns.abort(id, turn.turnId);
          return reply.code(409).send({ code: 'lead_seat_unavailable', error: 'The selected lead or model is unavailable. Choose another helper before sending.' });
        }
        const roster = available.map((seat) => ({
          ...seat,
          ...(seat === selected && invocation !== null ? { headless_invocation: invocation } : {}),
          ...(seat['managed_google_text_only'] === true
            ? { work_eligible: true, enabled_for_council: false } : {}),
        }));
        const history = !contextAllowed || path.workflow !== undefined ? [] : chatHistory?.messages(id) ?? [];
        const previous = await ownedConversation(history, id, scope?.projectId ?? null, contextAllowed && path.workflow === undefined ? text : undefined);
        if (askPaths.get(id)?.generation !== lease) {
          if (turn !== null) chatTurns.abort(id, turn.turnId);
          return reply.code(409).send({ error: 'The chat closed while reading the previous answer. Nothing was sent.' });
        }
        const resumed = history.some((entry) => String(entry.kind) === 'transport_resumed');
        const pointed = previous.pointed === true ? recordedConversation(previous.messages, previous.budget ?? TAIL_MAX) : null;
        const context = change !== undefined && change.change.runId === undefined
          ? pointed === null ? change.packet : packetForPointed(change.packet, pointed)
          : resumed || previous.added ? recordedConversation(previous.messages, previous.budget) : null;
        const handoffContext = withPreface(pending.preface, context);
        // crew#823: the run is titled by the operator's question (every reader titles a run from
        // `problem`); the scope statement grounds the seats from the first answer step's
        // instructions instead of standing in as the run's title.
        const instructions =
          scope !== undefined ? `${chatScopeStatement(id, scope, rules, statementOpts)}\n\n${handoffContext}` : handoffContext;
        const input: LaunchRunInput = {
          problem: text,
          sessionId: randomUUID(),
          clisJson: JSON.stringify(roster),
          // A workflow chat is one seat and asks for no reviewer (crew#1157).
          plan: {
            steps: [turnStep(stepId, instructions, turnBudgetSecs)],
            ...(turnWorkflow === undefined ? { monitors: { asked: 1 } } : {}),
          },
          ...(path.primary !== undefined ? { primary: path.primary } : {}),
          ...(repoRef !== undefined ? (delivers ? { repoRef, deliver: 'pr' as const } : { repoRef }) : {}),
          ...(projectId !== undefined ? { projectId } : {}),
          ...(scope?.kind === 'project' && codeGraphDb !== null ? { projectGraph: { dbPath: codeGraphDb } } : {}),
          // crew#1034: the scope's repositories are the run's read roots, graph or no graph — the
          // statement tells the seats to read them at their paths, so the boundary must let them.
          // DES-SYSTEM-CHAT: plus the chat's attachments directory, from launch (a run cannot gain a
          // read root later), so a file attached on any later turn is readable too.
          // DES-CHAT-ARTIFACTS-001 §5.1 (A1): and the directories the turn blocks copy artifacts (`open/`) and write run
          // briefs (`context/`) into, from launch, so a later turn's copies and briefs are readable too.
          ...(readRoots.length > 0 || attachRoot !== null || scope !== undefined
            ? {
              extraReadRoots: [
                ...readRoots,
                ...(attachRoot !== null ? [ensureDir(attachRoot)] : []),
                // At their real paths: a seat in a container sees a read root only there (see `seatPathOf`). Named from the
                // trusted scratch root's real path, never a child's (a child is the seat's to change; and no seat of this
                // chat exists yet: this is its first launch). Left out where the platform cannot write them safely, and
                // when they cannot be made: a plain chat still launches.
                ...(scope !== undefined ? turnReadRoots(scope.cwd) : []),
              ],
            }
            : {}),
          // wicked-core#1463: an "All repos" chat reads every registered repository; a unit whose
          // repositories pass the container copy-in's cap leaves out those that do not fit (each
          // with a note in its place) instead of failing every turn. A repo or project scope names
          // what the person asked about, so its repositories stay required.
          ...(scope?.kind === 'everything' && readRoots.length > 0 ? { optionalReadRoots: [...readRoots] } : {}),
        };
        // Owner-only chat runs: the run is the chat's own BEFORE the engine can emit its first frame, so no launch-time
        // frame or read can precede the ownership record (the durable record follows in recordRunLaunched below).
        if (input.sessionId !== undefined) {
          // The DURABLE private mark first (written and fsynced, kept with the chat's ownership data, independent of the audit
          // trail): when it cannot be made, the run is not launched at all.
          try {
            chatHistory?.markPrivateRun(input.sessionId, id);
          } catch (err) {
            if (turn !== null) chatTurns.abort(id, turn.turnId);
            askPaths.release(id, lease);
            return reply.code(503).send({ error: `the chat's privacy record could not be written, so nothing was launched: ${message(err)}` });
          }
          runTimingIndex.setAskPath(input.sessionId);
          runTimingIndex.setChatId(input.sessionId, id);
        }
        const runId = await adapter.launchRun(input);
        // The scope's roots (not the attachments directory) are what a later turn compares against.
        if (!askPaths.started(id, generation, runId, stepId, input.projectGraph?.dbPath ?? null, readRoots)) {
          // The chat was closed (End) while the launch was in flight: the run must not outlive it.
          await adapter.cancelRun(runId).catch(() => undefined);
          if (turn !== null) chatTurns.abort(id, turn.turnId);
          return reply.code(409).send({ error: `chat '${id}' was closed while its path was launching; the run was cancelled` });
        }
        pending.commit();
        persistAccepted(pending.preface, { runId, stepId }, () => {
          runtime.linkChatRun?.(id, runId);
          if (projectId !== undefined) {
            // crew#823: the engine attached the crew.run membership with the launch record (as for
            // POST /runs); this is the post-commit half — the run DTO's `project_id` and the /ws
            // frames read the index, and the membership event says the run joined the chat's project.
            projects.index.set(runId, projectId);
            projects.bus?.emit(
              MEMBERSHIP_ATTACHED,
              { project_id: projectId, member: { kind: 'crew.run', ref: runId }, actor: actorOf(req).id },
              membershipAttachedKey(projectId, 'crew.run', runId, Date.now()),
            );
          }
          recordRunLaunched(audit, runTimingIndex, actorOf(req), runId, {
            chatId: id,
            askPath: true,
            ...(repoRef !== undefined ? { repoRef } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
            ...(turnWorkflow !== undefined ? { chatWorkflow: turnWorkflow.name } : {}),
            deliver: delivers ? 'pr' : 'none',
          });
        });
        if (change !== undefined && change.change.runId === undefined) {
          try {
            leadChanges?.launched(change.change.id, runId, turnId);
          } catch (err) {
            req.log.warn(`could not record lead change ${change.change.id} on ${runId}: ${message(err)}`);
          }
        }
        return reply.code(202).send({
          seats: voice, turnId, runId, stepId, ...singleSeat202,
        });
      }
      const stepId = askPaths.nextStep(id);
      // crew#1033: EVERY answer step carries the scope statement, as the first one does. A seat on a
      // single-shot carrier (codex on the wrapped carrier) remembers nothing of the first turn, so a
      // follow-up told only the question answered "the supplied repository contains only tmp".
      // Ordinary conversations also need the visible messages when a fresh worker answers.
      // Reuse only the owner's transcript. The current scope and grants still govern new actions.
      const history = contextAllowed && path.workflow === undefined
        ? chatHistory?.messages(id) ?? chatTranscripts?.read(id) ?? [] : [];
      const { messages, budget } = await ownedConversation(history, id, scope?.projectId ?? null, contextAllowed && path.workflow === undefined ? text : undefined);
      if (askPaths.get(id)?.generation !== lease) {
        if (turn !== null) chatTurns.abort(id, turn.turnId);
        return reply.code(409).send({ error: 'The chat closed while reading the previous answer. Nothing was sent.' });
      }
      const conversation = recordedConversation(messages, budget);
      const previous = withPreface(pending.preface, conversation);
      const instructions = scope !== undefined ? `${chatScopeStatement(id, scope, rules, statementOpts)}\n\n${previous}` : previous;
      // The continuation answers the path run's gate: under the per-run decision lock it re-reads the
      // run and is judged by the record before it proposes or confirms anything (crew#1083 round 7).
      // The status read above is a pre-check that changes nothing; this read is the one that counts.
      const pathRunId = path.runId;
      const refused = await decideExclusively(pathRunId, async (): Promise<{ code: number; body: unknown } | null> => {
        const view = await adapter.runView(pathRunId);
        if (view === undefined || view.session.status !== 'awaiting_human') {
          return { code: 409, body: {
            code: 'turn_in_flight',
            error: `chat '${id}': its path ${pathRunId} is ${view?.session.status ?? 'gone'}, not waiting for your turn — nothing was sent`,
            chatId: id,
            runId: pathRunId,
          } };
        }
        const decided = await gateForDecision(view, undefined, actorOf(req));
        if ('refusal' in decided) return decided.refusal;
        await adapter.proposePlan(pathRunId, { steps: [turnStep(stepId, instructions, turnBudgetSecs)] }, turnId);
        await adapter.confirmGate(pathRunId, true);
        return null;
      });
      if (refused !== null) {
        askPaths.release(id, lease);
        if (turn !== null) chatTurns.abort(id, turn.turnId);
        return reply.code(refused.code).send(refused.body);
      }
      askPaths.release(id, lease);
      if (!askPaths.continued(id, lease, stepId)) {
        // Closed between the proposal and here: the DELETE cancelled the run this was accepted on.
        return reply.code(409).send({ error: `chat '${id}' was closed while the message was in flight; its path was cancelled` });
      }
      pending.commit();
      persistAccepted(pending.preface, { runId: pathRunId, stepId }, () => undefined);
      return reply.code(202).send({ seats: voice, turnId, runId: pathRunId, stepId, ...singleSeat202 });
    } catch (err) {
      askPaths.release(id, lease);
      if (turn !== null) chatTurns.abort(id, turn.turnId);
      return reply.code(400).send({ error: message(err) });
    }
  });
  // DES-CHAT-ARTIFACTS-001 §4.3 (A2): the ONLY way a proposal starts work. Capability, person and owner are checked
  // first on every call (a worker or system actor is refused even on an `accepting` proposal); the service then takes
  // the proposal's lock and looks for what already happened before any state check.
  const ProposalPatchValue = z.union([z.string().max(200), z.number(), z.boolean()]);
  const ProposalDecisionSchema = z.strictObject({
    decision: z.enum(['go', 'not_now']),
    edits: z.strictObject({
      title: z.string().max(400).optional(),
      brief: z.string().max(16000).optional(),
      sources: z.array(z.string().min(1).max(300)).max(32).optional(),
      repos: z.array(z.string().min(1).max(200)).max(16).optional(),
      project: z.string().max(200).nullable().optional(),
      ask: z.string().max(8000).optional(),
      allow: z.array(z.string().min(1).max(128)).max(64).optional(),
      name: z.string().max(200).optional(),
      patch: record(z.string().max(40), ProposalPatchValue).optional(),
      url: z.string().max(2048).optional(),
      audience: z.string().max(800).optional(),
      show: z.string().max(4000).optional(),
      helpers: z.array(z.string().min(1).max(64)).max(8).optional(),
      // (api-types 0.192.0, DES-CATALOG-002 §4.6) a job's edits, merged by the revision rules before Go.
      option: z.string().trim().min(1).max(80).nullable().optional(),
      depth: z.enum(['quick', 'standard', 'deep']).nullable().optional(),
      repoRef: z.string().trim().min(1).max(200).optional(),
      seats: z.array(z.string().min(1).max(64)).min(1).max(8).optional(),
      inputs: RevisionEditsSchema.shape.inputs,
    }).optional(),
    // (api-types 0.196.0, operator ruling 2026-11-06) a job's Start chooses how it runs: `true` = a power run (no plan
    // gate), `false` = it stops at its plan. Absent = it stops at its plan, as before.
    power: z.boolean().optional(),
    reducedAssurance: z.boolean().optional(),
    helperGateSeats: z.array(z.string().trim().min(1).max(64)).min(1).max(8).optional(),
    rigorProfile: RigorProfileSchema.optional(),
  });
  /** (api-types 0.192.0) `POST /chats/:id/proposals`: a person-made proposal, or a revision of the open one. */
  const PersonProposalSchema = z.union([
    z.strictObject({
      card: z.string().trim().min(1).max(120),
      option: z.string().trim().min(1).max(80).nullable().optional(),
      depth: z.enum(['quick', 'standard', 'deep']).nullable().optional(),
      priorAnswer: z.strictObject({ runId: z.string().trim().min(1).max(128), quote: z.string().min(1).max(150) }).optional(),
      words: z.string().max(8000).optional(),
      source: z.enum(['pick', 'command', 'question', 'suggestion', 'swap']),
      requestId: z.string().trim().min(1).max(128),
    }),
    z.strictObject({
      revises: z.string().trim().min(1).max(400),
      edits: PersonRevisionEditsSchema,
      source: z.enum(['swap', 'suggestion', 'question']),
      requestId: z.string().trim().min(1).max(128),
      words: z.string().max(2000).optional(),
    }),
  ]);
  /** The checks every person route makes before a proposal is read: the capability, a person, the chat is theirs. */
  const personChatGate = (req: FastifyRequest, id: string, what: string): { refusal: { code: number; body: unknown } } | { actor: import('../core/types.js').Actor; instance: string | null } => {
    const actor = actorOf(req as { actor?: import('../core/types.js').Actor });
    if (!isHumanOperator(actor)) {
      audit.record('chat.proposal.refused', actor, { detail: { chatId: id, reason: 'not_a_person', what } });
      return { refusal: { code: 403, body: { code: 'proposal_refused', error: `only a person ${what} (you are ${actor.kind}/${actor.trust}). Nothing was started.` } } };
    }
    const viewer = security.authMode === 'required' ? actor.id : null;
    if (!CHAT_ID.test(id) || chatHistory === null || !chatHistory.visibleTo(id, viewer)) {
      return { refusal: { code: 404, body: { error: `no chat ${id} on this daemon` } } };
    }
    return { actor, instance: chatHistory.stateOf(id)?.instance ?? null };
  };
  app.post(
    `${V}/chats/:id/proposals`,
    { config: { manifest: { requestType: 'PersonProposalBody | PersonRevisionBody', responseType: 'PersonProposalResponse', statusCodes: [200, 201, 400, 403, 404, 409] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!chatArtifactFlags.proposals || !chatJobProposalsOn) return reply.code(404).send({ error: 'this daemon does not take job proposals from a chat' });
      const gate = personChatGate(req, id, 'proposes a job');
      if ('refusal' in gate) return reply.code(gate.refusal.code).send(gate.refusal.body);
      const parsed = PersonProposalSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
      const body = 'revises' in parsed.data
        ? clean({ ...parsed.data, edits: clean(parsed.data.edits) }) as import('../core/types.js').PersonRevisionBody
        : clean(parsed.data) as import('../core/types.js').PersonProposalBody;
      const out = await chatProposals.propose(id, body, gate.actor, gate.instance);
      return reply.code(out.code).send(out.body);
    },
  );
  app.post(
    `${V}/chats/:id/proposals/:pid`,
    { config: { manifest: { requestType: 'ChatProposalDecisionBody', responseType: 'ChatProposalDecisionResponse', statusCodes: [200, 400, 403, 404, 409, 422, 502, 503] } } },
    async (req, reply) => {
      const { id, pid } = req.params as { id: string; pid: string };
      if (!chatArtifactFlags.proposals) return reply.code(404).send({ error: 'this daemon does not answer chat proposals' });
      const actor = actorOf(req);
      if (!isHumanOperator(actor)) {
        audit.record('chat.proposal.refused', actor, { detail: { chatId: id, pid, reason: 'not_a_person' } });
        return reply.code(403).send({
          code: 'proposal_refused',
          error: `only a person answers a proposal (you are ${actor.kind}/${actor.trust}). Nothing was started.`,
        });
      }
      const viewer = security.authMode === 'required' ? actor.id : null;
      if (!CHAT_ID.test(id) || chatHistory === null || !chatHistory.visibleTo(id, viewer)) {
        return reply.code(404).send({ error: `no chat ${id} on this daemon` });
      }
      // The instance these checks passed against: nothing is recorded on a chat that reuses the id meanwhile.
      const instance = chatHistory.stateOf(id)?.instance ?? null;
      const parsed = ProposalDecisionSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      // Optional fields arrive as absent, never as `undefined` (the contract's exact optional shape).
      const edits = parsed.data.edits === undefined
        ? undefined
        : (Object.fromEntries(Object.entries(parsed.data.edits).filter(([, v]) => v !== undefined)) as import('../core/types.js').ProposalEdits);
      const out = await chatProposals.decide(id, pid, {
        decision: parsed.data.decision,
        ...(edits !== undefined ? { edits } : {}),
        ...(parsed.data.power !== undefined ? { power: parsed.data.power } : {}),
        ...(parsed.data.reducedAssurance !== undefined ? { reducedAssurance: parsed.data.reducedAssurance } : {}),
        ...(parsed.data.helperGateSeats !== undefined ? { helperGateSeats: parsed.data.helperGateSeats } : {}),
        ...(parsed.data.rigorProfile !== undefined ? { rigorProfile: parsed.data.rigorProfile } : {}),
      }, actor, instance);
      return reply.code(out.code).send(out.body);
    },
  );
  const ChatSeatsSchema = z.strictObject({
    clis: z.array(z.string().min(1)).min(1).max(8),
  });
  app.post(
    `${V}/chats/:id/seats`,
    // Typed like every neighbouring chat route (review HIGH-1): the names bind the 0.39.0 api-types
    // mirror to this row — `ChatSeatsBody { clis }` in, `ChatSeatsResponse { chatId, seats, refused, reseated?, note? }`
    // out (the 201's own `ChatSeatOutcome` / `ChatSeatRefusal` shapes, which 0.38.0 already ships).
    {
      config: {
        manifest: {
          requestType: 'ChatSeatsBody',
          responseType: 'ChatSeatsResponse',
          statusCodes: [200, 400, 404, 409],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (refuseHiddenChat(req, reply, id)) return reply;
      const parsed = ChatSeatsSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      }
      const engine = chatScopes.engineOf(id);
      // ASK-C1: a chat is open here when it has a path record (every open leaves one, scoped or
      // not) — the engine scope alone is the pool-era test.
      const launched = askPaths.get(id);
      if (engine === undefined && launched === undefined) {
        return reply.code(404).send({
          error: `chat ${id} is not open on this daemon — open a chat first, then re-seat into it`,
        });
      }
      const clis = [...new Set(parsed.data.clis)];
      // A seat mid-turn is not re-warmed under its own reply (the same rule as a send).
      const inFlight = chatTurns.inFlight(id, clis);
      if (inFlight !== null) {
        return reply.code(409).send(turnInFlightBody(id, inFlight, 'No seat was re-warmed.'));
      }
      // ASK-C1: the path's roster is handed to the engine at launch and never updated after —
      // a seat admitted later would be reported eligible and never reach the run (codex on #808
      // r2, 6). Re-seat before the first message; after it, a new chat.
      if (launched?.runId !== undefined) {
        return reply.code(409).send({
          error: `chat '${id}' has launched its path (${launched.runId}); its seats are fixed for this ask — open a new chat to seat ${clis.join(', ')}`,
          chatId: id,
          runId: launched.runId,
        });
      }
      // crew#1157 (xreview on #1160): an analysis chat seats ONE helper; a re-seat may re-warm that
      // seat, never add another.
      if (launched?.workflow !== undefined && !(clis.length === 1 && launched.eligible.includes(clis[0]!))) {
        return reply.code(409).send({
          code: 'analysis_one_seat',
          error: `chat '${id}' is an analysis (${launched.workflow}) and seats one helper (${launched.eligible.join(', ')}); open a new chat to ask another`,
          chatId: id,
        });
      }
      if (launched?.busy === true) {
        // The first message is launching with the roster as it stands (codex on #808 r3, 4).
        return reply.code(409).send({
          code: 'turn_in_flight' as const,
          error: `chat '${id}' is launching its path with the seats as they stand — a seat added now would never reach the run. Nothing was re-seated.`,
          chatId: id,
        });
      }
      try {
        // ASK-C1 / #1482: a re-seat REPLACES the path's eligible roster with the named seats that
        // pass admission NOW, in the order named; none passing leaves the roster as it stands.
        // Nothing is warmed and the engine is not called.
        const scopeNow = chatScopes.get(id);
        const scopedChat = (scopeNow?.kind ?? 'none') !== 'none' && scopeNow?.kind !== 'system';
        const reseatKind = scopeNow?.kind === 'repos' && scopeNow.repos.length === 1 ? 'path-bound' : 'path';
        const standingNow = rosterWithStanding();
        const seats = clis.map((cliKey) => {
          const seat = standingNow.find((s) => String(s.key) === cliKey);
          if (seat === undefined) return { cliKey, ok: false, error: `seat '${cliKey}' is not in the roster` };
          const admission = chatSeatAdmission(
            // IG1-crew-2: the standing seat carries the engine's `governance_class` and the pin
            // reading, so a scoped ask admits by the seat's governance mode (reason names it).
            seat as StandingSeat,
            seat.auth ?? 'unknown',
            scopedChat,
            reseatKind,
          );
          return admission.ok ? { cliKey, ok: true } : { cliKey, ok: false, error: admission.reason };
        });
        const passing = seats.filter((s) => s.ok).map((s) => s.cliKey);
        askPaths.admit(id, passing);
        const refused = chatScopes.foldSeats(id, seats);
        if (passing.length === 0) {
          return { chatId: id, seats, refused, reseated: false, note: "Nothing was re-seated; the chat's seats are unchanged." };
        }
        return { chatId: id, seats, refused };
      } catch (err) {
        return reply.code(400).send({ error: message(err) });
      }
    },
  );

  // Enumerate live chats (FINDING-027 gap 4). Chat sessions deliberately outlive the page, and
  // their ids are minted client-side — so before this route the only record of an orphaned seat
  // lived in the tab that abandoned it, and an operator could not reclaim one without restarting
  // the daemon. Registered BEFORE `/chats/:id` is irrelevant to fastify (it routes on the literal
  // segment first), but the order reads the way the routes nest.
  app.get(
    `${V}/chats`,
    { config: { manifest: { responseType: 'ChatListResponse', statusCodes: [200, 400, 501] } } },
    async (req, reply) => {
    // DES-SYSTEM-CHAT (api-types 0.137.0): the paged history rides beside the live rows.
    const q = req.query as { limit?: string | string[]; cursor?: string | string[]; status?: string | string[] };
    const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
    const limitRaw = one(q.limit);
    const limit = limitRaw === undefined ? undefined : Number(limitRaw);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > CHAT_HISTORY_MAX_LIMIT)) {
      return reply.code(400).send({ error: `\`limit\` must be a whole number from 1 to ${CHAT_HISTORY_MAX_LIMIT}` });
    }
    const cursor = one(q.cursor);
    if (cursor !== undefined && decodeCursor(cursor) === null) return reply.code(400).send({ error: '`cursor` is not a cursor this daemon issued' });
    const status = one(q.status) ?? 'all';
    if (status !== 'all' && status !== 'open' && status !== 'closed') {
      return reply.code(400).send({ error: '`status` must be open, closed or all' });
    }
    const history =
      chatHistory === null
        ? {}
        : chatHistory.list({
            ...(limit !== undefined ? { limit } : {}),
            cursor: cursor ?? null,
            status,
            actorId: security.authMode === 'required' ? actorOf(req).id : null,
            liveCli: (cid) => askPaths.get(cid)?.pa ?? null,
            isLive: (cid) => askPaths.get(cid) !== undefined || chatScopes.get(cid) !== undefined,
            include: (cid) => advisoryStore?.isThread(actorOf(req).id, cid) !== true,
          });
    try {
      const pool = await adapter.chatList().catch((err: unknown) => {
        if (err instanceof ChatUnsupportedError) return [];
        throw err;
      });
      // ASK-C1: an ask path is a chat of this daemon with no engine pool row — listed from the
      // ask-path index (the pool entries stay until ASK-K4 deletes the pool).
      const paths = askPaths.list().map((p) => {
        const engine = chatScopes.engineOf(p.chatId);
        return {
          chatId: p.chatId,
          seats: [...p.eligible],
          idleSecs: null,
          ...(engine !== undefined ? { cwd: engine.cwd, codeGraphDb: engine.codeGraphDb ?? null, readRoots: [...engine.readRoots] } : {}),
        };
      });
      const seen = new Set(paths.map((p) => p.chatId));
      // Under `auth: required` a live chat another actor opened is not listed (its history entry
      // names its opener); local mode lists every live chat, as before.
      const viewer = security.authMode === 'required' ? actorOf(req).id : null;
      const mine = (cid: string): boolean => advisoryStore?.isThread(actorOf(req).id, cid) !== true
        && (viewer === null || chatHistory === null || chatHistory.entry(cid) === null || chatHistory.visibleTo(cid, viewer));
      return { chats: [...paths, ...pool.filter((c) => !seen.has(c.chatId))].filter((c) => mine(c.chatId)), ...history };
    } catch (err) {
      // A build that cannot do chat is a capability gap, not a bad request: 501 tells an operator to
      // upgrade rather than to fix a call that was already correct. Branching on the type, not on
      // the message — regexing the text here caught the missing-binding phrasing and missed the
      // engine's own ("chat unsupported: engine spawned without the ACP runner"), so half of one
      // condition answered 400.
      return reply
        .code(err instanceof ChatUnsupportedError ? 501 : 400)
        .send({ error: message(err) });
    }
    },
  );

  // ── Interactive documents, daemon-wide, WITHOUT spawning a bridge (wave 6, studio #263) ──────
  // The per-project listing (`GET /projects/:id/interactive/api/docs`) asks the project's bridge —
  // one `wicked-interactive serve` per project root, ≈60 s cold start — so a skin must never fan
  // it out on mount. This reads what the bridge reads (every project's docs root, each slug child
  // carrying a `versions.json`) plus what only the daemon knows (the seams that answered each doc
  // and the runs they launched, from the handoff ledgers). `?includeRetired=1` lists tombstones.
  app.get(
    `${V}/interactive/docs`,
    { config: { manifest: { responseType: 'InteractiveDocsListing', statusCodes: [200] } } },
    async (req) => {
      const q = req.query as { includeRetired?: string | string[] };
      const flag = Array.isArray(q.includeRetired) ? q.includeRetired[0] : q.includeRetired;
      const listing = await listInteractiveDocs({
        adapter,
        settings: projectSettings,
        docRuns,
        // crew#896: the index carries the grounding the per-project list carries.
        ...(runtime.docGrounding !== undefined ? { groundingStore: runtime.docGrounding } : {}),
        includeRetired: flag === '1' || flag === 'true',
      });
      // The document is the project's; the id of a private chat's run that worked on it is its opener's only.
      return { ...listing, docs: listing.docs.map((d) => ({ ...d, runs: d.runs.filter((id) => !runHiddenFrom(req, id)) })) };
    },
  );

  /** (B2) Only the chat's own person sees or uses an offered action (the rule a message's `context` follows). */
  const mayUseOffers = (req: FastifyRequest, id: string): boolean => {
    const ownsChat = chatHistory === null || chatHistory.visibleTo(id, security.authMode === 'required' ? actorOf(req).id : null);
    return actorOf(req).kind === 'human' && ownsChat;
  };
  const offeredActionsFor = async (req: FastifyRequest, id: string): Promise<{ offeredActions?: unknown[] }> => {
    if (!mayUseOffers(req, id)) return {};
    const offer = await chatProposals.followUpOffer(id).catch(() => null);
    return offer === null ? {} : { offeredActions: [offer] };
  };

  // (B2) The click on the offered "include the review follow-ups": the capped, sanitised block for the composer. It reads
  // only this chat's CURRENT job (the one the offer names); it sends nothing, records nothing, and attaches no run brief.
  app.get(
    `${V}/chats/:id/followups/:runId`,
    { config: { manifest: { statusCodes: [200, 403, 404, 409, 503] } } },
    async (req, reply) => {
      const { id, runId } = req.params as { id: string; runId: string };
      if (refuseHiddenChat(req, reply, id)) return reply;
      void reply.header('cache-control', 'no-store');
      if (!mayUseOffers(req, id)) {
        return reply.code(403).send({ code: 'chat_context_refused', error: `only the person who opened chat '${id}' can include a job's follow-ups in it. Nothing was read.` });
      }
      const offer = await chatProposals.followUpOffer(id).catch(() => null);
      if (offer === null) return reply.code(404).send({ code: 'no_followups', error: `chat '${id}' has no finished job with review follow-ups to include` });
      if (offer.runId !== runId) return reply.code(409).send({ code: 'not_current_job', error: `run ${runId} is not this chat's current job; reload the chat for its current offer` });
      const run = await adapter.runView(runId).catch(() => undefined);
      const found = run === undefined ? undefined : await evaluatorFollowUps(run).catch(() => undefined);
      if (found === undefined) return reply.code(503).send({ code: 'followups_unreadable', error: `the follow-ups of run ${runId} could not be read now; try again` });
      const block = followUpBlock(offer.label, found);
      if (block.count === 0) return reply.code(404).send({ code: 'no_followups', error: `run ${runId} has no review follow-ups to include` });
      return { runId, label: offer.label, count: block.count, shown: block.shown, text: block.text };
    },
  );

  app.get(
    `${V}/chats/:id`,
    { config: { manifest: { responseType: 'ChatDetailResponse', statusCodes: [200, 400, 404] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (refuseHiddenChat(req, reply, id)) return reply;
      const instance = security.authMode === 'required' ? chatHistory?.stateOf(id)?.instance : undefined;
      try {
        await chatProposals.recheckHeldSeats(id).catch(() => false);
        const owned = leadChanges === null ? null : leadOwner(req, id);
        const selection = owned === null ? undefined : leadChanges?.latest(owned.owner.id, id, owned.state.instance)?.change.to;
        // The scope recorded at open (crew#502) — `null` for a chat this daemon did not open — and
        // the seats refused at open (F-A45-011), so the studio's admission copy survives a reload.
        const detail = {
          chatId: id,
          // ASK-C1: the eligible roster is the chat's seats (no warm pool); a chat this daemon
          // did not open answers `[]`.
          seats: askPaths.get(id)?.eligible ?? [],
          scope: chatScopes.get(id) ?? null,
          ...(selection === undefined ? {} : { model: selection.model, modelSource: selection.modelSource }),
          refused: chatScopes.refusedOf(id) ?? null,
          ...(askPaths.view(id) !== undefined ? { path: askPaths.view(id) } : {}),
          // (B2) The actions offered for the chat's current job: only to the chat's own person, never to the lead.
          ...(await offeredActionsFor(req, id)),
          // DES-L5 (D-13): the transcript so far, append order — `[]` before the first persisted
          // turn. The file goes with the chat on `chatClosed` UNLESS a run promoted from it is still
          // live (crew#619 retention — dropped when that run terminals), so a reclaimed id answers
          // `[]` only once no promoted run holds the old file.
          // (F1/F2) Served like `GET /chats/:id/messages`: an open job or document reads blocked while `newWorkSeats`
          // can't be honored.
          ...(chatTranscripts !== undefined ? { messages: await chatProposals.withSeatsSetting(chatTranscripts.read(id)) } : {}),
        };
        if (security.authMode === 'required' && (!instance || chatHistory?.stateOf(id)?.instance !== instance)) {
          return reply.code(404).send({ error: `no chat ${id} on this daemon` });
        }
        return detail;
      } catch (err) {
        return reply.code(400).send({ error: message(err) });
      }
    },
  );

  // Ending a chat — shared by DELETE (end + delete its history) and POST /close (end, keep it).
  const endChat = async (
    id: string,
    /** Runs right after the close fold, with NO await before it: the id cannot have been reopened
     *  yet, so a history operation here can never land on a replacement chat (xreview r1 on #1140). */
    afterFold?: () => void,
  ): Promise<{ ok: true; cancelError?: { runId: string; error: string } } | { ok: false; error: string; code?: 'chat_changed' }> => {
    // crew#1279 (coord r1 on #1720): the instance the caller checked, read before the wait for a held Go. A chat closed
    // by another route meanwhile whose id a new chat reused is not this close's to end (fence by generation).
    const expected = chatHistory?.stateOf(id)?.instance ?? null;
    // DES-SYSTEM-CHAT: the answering CLI the history names is the path's PA, while it is known.
    const pa = askPaths.get(id)?.pa;
    if (pa !== undefined && pa !== null) chatHistory?.setCli(id, pa);
    // The scratch root goes with the chat at once, whether or not the engine still knew it
    // (crew#502). ASK-C1: the daemon owns the close, so the id is HELD — no grace timer — until
    // this close settles below; a reopen meanwhile is refused and a second DELETE joins this one
    // (nothing of the closed chat can land on a reuse — codex on #808 r5).
    // crew#1279: the close is committed under Go's admission of this chat, so it waits for a launch in flight. Only the
    // hold is under it: a second DELETE still joins the settling close at once.
    const ticket = await chatProposals.admitChat(id, async () => {
      const now = chatHistory?.stateOf(id)?.instance ?? null;
      return now !== null && now !== expected ? ('changed' as const) : chatScopes.holdClose(id);
    });
    if (ticket === 'changed') {
      return { ok: false as const, code: 'chat_changed' as const, error: `chat ${id} was closed while this request waited, and its id now belongs to a new chat; nothing was changed` };
    }
    if (ticket === null) return { ok: true as const };
    chatTurns.closed(id);
    // ASK-C1: End cancels the path (`path.ended{status:"cancelled"}`); the engine holds no chat
    // row for an ask, so the daemon closes the id itself and the transcript follows the chat
    // through the same `chatClosed` fold a pool chat used (dropped unless a promoted run retains it).
    const path = askPaths.close(id);
    try {
      const projectId = projects.index.projectOf(id) ?? undefined;
      const frame = {
        type: 'chatClosed',
        chat: id,
        reason: 'closed',
        ...(projectId !== undefined ? { project_id: projectId } : {}),
      } as CoreEvent;
      // The server's fold (scope slot, decisions, considerations, retention-aware transcript
      // drop) and the /ws fan-out — the same path an engine `chatClosed` took. Folded BEFORE the
      // awaited cancel: a close that lands after an await can land on a chat that reused the id
      // meanwhile (codex on #808 r2, 2). AWAITED: the decision recorder settles the chat's open
      // turns under the chat's own project before the id is free (the slot is parked `closing`
      // meanwhile, so a reopen waits), and only then is nothing of the closed chat pending
      // (codex on #808 r4, 1).
      if (runtime.closeChat !== undefined) await runtime.closeChat(frame, path?.runId, ticket);
      else {
        chatScopes.closeHeld(id, ticket);
        runtime.broadcast?.(frame);
      }
      afterFold?.();
      if (path?.runId !== undefined) {
        const runId = path.runId;
        const cancelled = await adapter.cancelRun(runId).then(() => null, (err: unknown) => message(err));
        if (cancelled !== null) return { ok: true as const, cancelError: { runId, error: cancelled } };
      }
      return { ok: true as const };
    } catch (err) {
      return { ok: false as const, error: message(err) };
    } finally {
      // Never left held: a fold that threw frees the id here (its own close settles it otherwise).
      chatScopes.closeHeld(id, ticket);
    }
  };

  app.delete(`${V}/chats/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    // DES-SYSTEM-CHAT: DELETE also deletes the chat's history and attachments (POST /close keeps them)
    // — under `auth: required` only its opener's (another actor's chat is not this caller's to end).
    const viewer = security.authMode === 'required' ? actorOf(req).id : null;
    if (chatHistory !== null && chatHistory.entry(id) !== null && !chatHistory.visibleTo(id, viewer)) {
      return reply.code(404).send({ error: `no chat ${id} on this daemon` });
    }
    const removeHistory = (): void => {
      chatHistory?.remove(id);
      chatAttachments.removeChat(id);
    };
    const ended = await endChat(id, removeHistory);
    if (!ended.ok) return ended.code !== undefined ? reply.code(409).send({ code: ended.code, error: ended.error }) : reply.code(400).send({ error: ended.error });
    // A chat the daemon no longer held (no fold ran): its kept history goes too.
    if (chatHistory?.entry(id) !== null && chatScopes.get(id) === undefined && askPaths.get(id) === undefined) removeHistory();
    return { ok: true };
  });

  // DES-SYSTEM-CHAT (api-types 0.137.0): end the chat and KEEP its history and attachments.
  app.post(
    `${V}/chats/:id/close`,
    { config: { manifest: { responseType: 'ChatCloseResponse', statusCodes: [200, 400, 404, 409, 501, 502] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (chatHistory === null) return reply.code(501).send({ error: 'this daemon keeps no chat history' });
      const viewer = security.authMode === 'required' ? actorOf(req).id : null;
      const known = chatHistory.entry(id) !== null;
      if ((!known && askPaths.get(id) === undefined) || (known && !chatHistory.visibleTo(id, viewer))) {
        return reply.code(404).send({ error: `no chat ${id} on this daemon` });
      }
      // The close fold archives it; closing here too (before the id is free) covers a route set
      // without the fold, and is a no-op after it.
      chatHistory.intendClose(id, 'closed_by_person');
      const ended = await endChat(id, () => chatHistory.closed(id, 'closed_by_person'));
      if (!ended.ok) return ended.code !== undefined ? reply.code(409).send({ code: ended.code, error: ended.error }) : reply.code(400).send({ error: ended.error });
      const chat = chatHistory.entry(id);
      if (chat === null) return reply.code(404).send({ error: `chat ${id} has no history on this daemon` });
      if (ended.cancelError !== undefined) {
        // The chat is ended and its history kept, but its run was NOT cancelled: said, never "ok".
        return reply.code(502).send({
          error: `chat ${id} is closed and its history kept, but its run ${ended.cancelError.runId} could not be cancelled (${ended.cancelError.error}) — cancel it from the run`,
          runId: ended.cancelError.runId,
          chat,
        });
      }
      return { ok: true, chat };
    },
  );

  // DES-SYSTEM-CHAT (api-types 0.137.0): reopen a chat — its records, live or kept.
  app.get(
    `${V}/chats/:id/messages`,
    { config: { manifest: { responseType: 'ChatMessagesResponse', statusCodes: [200, 404, 501] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (chatHistory === null) return reply.code(501).send({ error: 'this daemon keeps no chat history' });
      const viewer = security.authMode === 'required' ? actorOf(req).id : null;
      const instance = viewer !== null ? chatHistory.stateOf(id)?.instance : undefined;
      const chat = chatHistory.visibleTo(id, viewer)
        ? chatHistory.entry(id, askPaths.get(id)?.pa ?? null, (cid) => askPaths.get(cid) !== undefined || chatScopes.get(cid) !== undefined)
        : null;
      // DES-CATALOG-002 §4.6: a read that finds a job proposal held by a turn that is gone (failed, expired, or forgotten
      // by a restart) releases it with its note first, so the proposal reads startable again.
      if (chat !== null) await chatProposals.reopenStale(id).catch(() => false);
      if (chat !== null) await chatProposals.reopenResumedRetry(id).catch(() => false);
      if (chat !== null) await chatProposals.recheckHeldSeats(id).catch(() => false);
      const messages = chat === null ? null : chatHistory.messages(id);
      if (chat === null || messages === null) return reply.code(404).send({ error: `no chat ${id} in this daemon's history` });
      // (F1/F2) An open job or document reads blocked while `newWorkSeats` can't be honored: a live state, read now.
      const shown = await chatProposals.withSeatsSetting(messages);
      if (viewer !== null && (!instance || chatHistory.stateOf(id)?.instance !== instance)) {
        return reply.code(404).send({ error: `no chat ${id} in this daemon's history` });
      }
      return { chat, messages: shown, attachments: chatAttachments.list(id) };
    },
  );

  // DES-SYSTEM-CHAT (api-types 0.137.0): upload files to a chat (multipart/form-data). The body is
  // buffered by a parser scoped to this route alone, capped a little over the per-message total;
  // the per-file and per-message caps, and the types (decided from the bytes), are checked before
  // anything is stored.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'multipart/form-data',
      { parseAs: 'buffer', bodyLimit: ATTACHMENT_MAX_MESSAGE_BYTES + 1024 * 1024 },
      (_req, body, done) => done(null, body),
    );
    scope.setErrorHandler((err, _req, reply) => {
      if ((err as { code?: unknown }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return reply.code(413).send(new AttachmentError(413, 'attachments_too_large', `the upload is over the ${Math.round(ATTACHMENT_MAX_MESSAGE_BYTES / 1048576)} MiB limit per message`).body());
      }
      if ((err as { code?: unknown }).code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        return reply.code(400).send(new AttachmentError(400, 'attachment_malformed', 'upload files as multipart/form-data').body());
      }
      return reply.send(err);
    });
    scope.post(
      `${V}/chats/:id/attachments`,
      { config: { manifest: { requestType: 'multipart/form-data', responseType: 'ChatAttachmentUploadResponse', statusCodes: [201, 400, 404, 413, 415] } } },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        // Only a chat open on this daemon takes files (a message can only be sent on one), and
        // under `auth: required` only its opener's.
        const viewer = security.authMode === 'required' ? actorOf(req).id : null;
        if (askPaths.get(id) === undefined || (chatHistory !== null && chatHistory.entry(id) !== null && !chatHistory.visibleTo(id, viewer))) {
          return reply.code(404).send({ error: `no open chat ${id} on this daemon` });
        }
        const boundary = boundaryOf(req.headers['content-type']);
        if (boundary === null || !Buffer.isBuffer(req.body)) {
          return reply.code(400).send(new AttachmentError(400, 'attachment_malformed', 'upload files as multipart/form-data with a boundary').body());
        }
        try {
          const attachments = chatAttachments.add(id, parseMultipart(req.body, boundary));
          return reply.code(201).send({ attachments, limits: ATTACHMENT_LIMITS });
        } catch (err) {
          if (err instanceof AttachmentError) return reply.code(err.status).send(err.body());
          throw err;
        }
      },
    );
  });

  // A unit's captured transcript. `unitKey` accepts the fully-qualified id (`run-1:survey`),
  // the id suffix (`survey`, `u3`), or the ordinal (`u3`, `3`) — see `resolveUnit`.
  //
  // A `null` body is never bare here. An unknown run or an unknown key is a 404 that names the
  // keys this run does have; a unit that exists but has no stored transcript answers 200 with
  // `outputUnavailable` saying WHICH cause applies — denied, not finished, or a store that
  // disagrees with itself. It previously answered `200 {"output": null}` to all four, so the
  // failed unit an operator opens during triage was the one that told them nothing (FINDING-006).
  // crew#720: the run's final-codebase zip (every delivery, every outcome). 404 for an unknown run
  // or one with no archive yet; the record (`AgentSession.codebase_archive`) names the same sha256,
  // which the answer also carries as `X-Content-SHA256`.
  app.get(
    `${V}/runs/:id/artifacts/codebase.zip`,
    { config: { manifest: { responseType: 'binary (application/zip)', statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const opened = runtime.codebaseArchives?.open(id) ?? null;
      if (opened === null || opened.rec.url !== codebaseArchiveUrl(id)) {
        opened?.stream.destroy();
        return reply.code(404).send({ error: `run ${id} has no codebase archive` });
      }
      const rec = opened.rec;
      const safe = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="${safe}-codebase.zip"`)
        .header('x-content-sha256', rec.sha256)
        .header('content-length', String(rec.bytes))
        .send(opened.stream);
    },
  );

  const ENGINE_UNREADABLE = Symbol('engine-transcript-unreadable');
  app.get(`${V}/runs/:id/units/:unitKey/output`, async (req, reply) => {
    const { id, unitKey } = req.params as { id: string; unitKey: string };
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    const unit = resolveUnit(run, unitKey);
    if (!unit) {
      return reply.code(404).send({
        error: `Unit '${unitKey}' not found in run ${id}`,
        units: unitKeysFor(run),
      });
    }
    const rawAttempt = (req.query as { attempt?: string | string[] }).attempt;
    const attemptArg = Array.isArray(rawAttempt) ? rawAttempt[0] : rawAttempt;
    const wanted = attemptArg === undefined || attemptArg === '' ? undefined : /^\d{1,9}$/.test(attemptArg) ? Number(attemptArg) : NaN;
    if (wanted !== undefined && !Number.isSafeInteger(wanted)) {
      return reply.code(400).send({ error: '`attempt` must be a non-negative integer' });
    }
    // Keyed off the unit RECORD (the same derivation the evidence bundle uses), not off the
    // caller's path segment — the two disagreeing is what made a resolvable unit unreadable.
    const output = await adapter.workOutput(coreUnitId(id, unit));
    // crew#848: which attempt those bytes are. The engine keeps one transcript per unit (the last
    // attempt that folded ok); the durable log has one `unitOutputCaptured` per attempt.
    let unreadable: unknown;
    const read = typeof adapter.runEvents === 'function'
      ? await adapter.runEvents(id).catch((err: unknown) => {
        unreadable = err ?? new Error('unknown');
        return null;
      })
      : null;
    // crew#2044: a log that lost records cannot say which attempt the stored bytes are, nor which attempts ran: the
    // same answer as an unreadable log (a named attempt is 503; the output is served without attempt metadata).
    const lost = lostFrom(read);
    if (lost.length > 0) unreadable = new RunHistoryLost(id, lost);
    const events = lost.length > 0 ? null : read;
    // crew#2024: a named attempt cannot be looked up in a log the engine cannot vouch for: "cannot tell", not a 404.
    if (wanted !== undefined && unreadable !== undefined) {
      return reply.code(503).send(unreadable instanceof RunHistoryLost ? { code: HISTORY_UNREADABLE, error: unreadable.message } : historyUnreadableBody(id, unreadable));
    }
    const attempts = capturedAttempts((events ?? []) as unknown as Record<string, unknown>[], unit.ord);
    // The engine names the attempt when it can: its resolution record carries `attempt`, and that record's text is
    // the stored text. Only an engine that cannot say (an older binding, a record that differs) is read by length.
    const coreId = coreUnitId(id, unit);
    // An engine record is used only when it is for THIS unit (fail closed: a record for another unit is "no record").
    // With the log unreadable or lossy there is no attempt metadata at all, so the engine is not asked either.
    const ask = async (n?: number) => {
      if (events === null || typeof adapter.unitTranscript !== 'function') return undefined;
      let rec: Awaited<ReturnType<NonNullable<typeof adapter.unitTranscript>>>;
      try {
        rec = await adapter.unitTranscript(coreId, n);
      } catch {
        return ENGINE_UNREADABLE;
      }
      return rec == null || rec.unit_id === coreId ? rec : null;
    };
    const asked = output !== null && wanted === undefined ? await ask() : undefined;
    const engineHead = asked === ENGINE_UNREADABLE ? null : asked;
    // The engine's number must be an attempt the log knows, else it is no label (a lagging or foreign number fails closed).
    const engineSays = engineHead != null && typeof engineHead.attempt === 'number' && engineHead.output === output
      && attempts.some((a) => a.attempt === engineHead.attempt) ? engineHead.attempt : undefined;
    // A rejected head's text is a partial, not a finished output: say so (additive).
    const headPartial = engineHead != null && engineHead.output === output && engineHead.partial === true ? { partial: true } : {};
    // Length is consulted only when the engine cannot answer at all; an engine that answered without confirming the
    // stored text leaves it unlabelled.
    const byLength = output !== null && engineSays === undefined && engineHead === undefined ? attributeStored(attempts, output) : { attempt: null, ambiguous: false };
    const served = output !== null ? (engineSays ?? byLength.attempt) : null;
    const latest = attempts[attempts.length - 1];
    const meta = {
      ...(served !== null ? { attempt: served } : {}),
      ...(latest !== undefined ? { latestAttempt: latest.attempt } : {}),
      ...(events !== null ? { attempts } : {}),
    };
    const label = (n: number | null) => { if (n !== null) void reply.header('x-wicked-unit-attempt', String(n)); };
    if (wanted !== undefined) {
      const rec = attempts.find((a) => a.attempt === wanted);
      if (rec === undefined) {
        return reply.code(404).send({
          error: `Unit ${unit.ord} of run ${id} has no attempt ${wanted} on record`,
          attempts: attempts.map((a) => a.attempt),
        });
      }
      // When the engine can say, it decides: attempt N's own retained text, labelled N, or nothing. Length is not consulted.
      const own = await ask(wanted);
      if (own === ENGINE_UNREADABLE) {
        // Cannot tell is not "no such attempt": the same status family as an unreadable history.
        return reply.code(503).send({ code: 'transcript_unreadable', error: `The engine's transcript record for attempt ${wanted} of unit ${unit.ord} of run ${id} could not be read, so it cannot be said whether the attempt has text. Retry.` });
      }
      if (own !== undefined) {
        if (own !== null && own.attempt === wanted && typeof own.output === 'string') {
          label(wanted);
          return reply.send({ output: own.output, ...meta, attempt: wanted, ...(own.partial ? { partial: true, ...(own.phase_status !== undefined ? { stepStatus: own.phase_status } : {}) } : {}) });
        }
        return reply.send({ output: null, ...meta, attempt: wanted, outputUnavailable: engineAttemptReason(unit, rec, own !== null && own.attempt === wanted ? 'blank' : 'none') });
      }
      if (output !== null && served === wanted) { label(served); return reply.send({ output, ...meta }); }
      return reply.send({ output: null, ...meta, attempt: wanted, outputUnavailable: attemptUnavailableReason(unit, rec, served, byLength.ambiguous) });
    }
    if (output !== null) {
      // A later attempt that left no transcript: the stored bytes are SUPERSEDED — say so, and why.
      label(served);
      if (served !== null && latest !== undefined && latest.attempt > served) {
        return reply.send({ output, ...meta, ...headPartial, superseded: true, latestUnavailable: attemptUnavailableReason(unit, latest, served, byLength.ambiguous) });
      }
      return reply.send({ output, ...meta, ...headPartial });
    }
    return reply.send({ output: null, ...meta, outputUnavailable: outputUnavailableReason(unit) });
  });

  // DC-S7 (§4.6): what the seats considered, set aside and cited for one chat turn or one unit
  // attempt. Operator+ (the rules are the project's doctrine). A cited rule is "unchecked", never
  // "followed" (B4). 404 when the transcript holds no such turn, or the run has no such unit.
  const operatorOnlyRead = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const actor = actorOf(req);
    if (trustAtLeast(actor, 'operator')) return true;
    void reply.code(403).send({ error: `Insufficient trust: considered needs 'operator' (you are '${actor.trust}')` });
    return false;
  };
  app.get(
    `${V}/chats/:id/turns/:turnId/considered`,
    { config: { manifest: { responseType: 'Consideration', statusCodes: [200, 403, 404] } } },
    async (req, reply) => {
      if (!operatorOnlyRead(req, reply)) return reply;
      const { id, turnId } = req.params as { id: string; turnId: string };
      if (refuseHiddenChat(req, reply, id)) return reply;
      const c = await considerations.forChatTurn(id, turnId);
      if (c === null) return reply.code(404).send({ error: `chat ${id} holds no turn ${turnId}` });
      return c;
    },
  );
  app.get(
    `${V}/runs/:id/units/:unitKey/considered`,
    { config: { manifest: { responseType: 'Consideration', statusCodes: [200, 400, 403, 404] } } },
    async (req, reply) => {
      if (!operatorOnlyRead(req, reply)) return reply;
      const { id, unitKey } = req.params as { id: string; unitKey: string };
      const raw = (req.query as { attempt?: string | string[] }).attempt;
      const attemptRaw = Array.isArray(raw) ? raw[0] : raw;
      const attempt = attemptRaw === undefined || attemptRaw === '' ? 0 : Number(attemptRaw);
      if (!Number.isInteger(attempt) || attempt < 0) {
        return reply.code(400).send({ error: '`attempt` must be a non-negative integer' });
      }
      const c = await considerations.forUnit(id, unitKey, attempt);
      if (c === null) return reply.code(404).send({ error: `run ${id} has no unit '${unitKey}'` });
      return c;
    },
  );

  // The whole run as one auditable JSON attachment: the run, its units (each with
  // the captured transcript), and the decision trail read back from core's durable
  // per-run event log — what actually happened, not a re-derivation of it.
  app.get(`${V}/runs/:id/evidence`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    const bundle = await buildEvidenceBundle(
      run,
      (unitId) => adapter.workOutput(unitId),
      (runId) => adapter.runEvents(runId),
    );
    return reply
      .header('Content-Disposition', `attachment; filename="${evidenceFilename(id)}"`)
      .send(bundle);
  });

  // ── Acceptance gate read (Phase 6a) ─────────────────────────────────────────
  // The QE evidence ledger's verdict + manifest for THIS run's repo, plus the
  // gate's deny-dominates resolution of the workflow's acceptance requirement.
  // Sits beside `/runs/:id/evidence` deliberately: evidence is what the RUN
  // recorded about itself; acceptance is what the QE pipeline recorded about
  // the repo the run worked on — two different systems of record, two routes.
  //
  // Always a 200 for a known run: "no ledger", "no verdict" and "FAIL" are
  // real answers about the gate (each a deny with its own reason), not errors
  // in the request. Only an unknown run 404s. `?qeRun=<id>` pins the read to
  // one QE run's newest verdict instead of the repo's newest overall.
  app.get(`${V}/runs/:id/acceptance`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { qeRun?: string | string[] };
    const qeRunRaw = Array.isArray(q.qeRun) ? q.qeRun[0] : q.qeRun;
    const qeRunId = qeRunRaw?.trim();
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    return acceptanceViewOf(run, { ...(qeRunId !== undefined && qeRunId !== '' ? { qeRunId } : {}) });
  });

  /**
   * One run's acceptance answer — the body `GET /runs/:id/acceptance` serves (wicked-core#850 EX-03).
   * `forceDeclared`: the run's assurance CONTRACT requires QE acceptance, so a verdict is owed even when no
   * phase raises `verified_evidence` — missing denies. A delivery's check reads its ledger half only
   * ({@link qeAcceptanceCheckFor}).
   */
  async function acceptanceViewOf(run: SessionView, opts: { qeRunId?: string; forceDeclared?: boolean; treeScoped?: boolean }) {
    const result = await buildAcceptanceView({
      ...(await acceptanceInputsOf(run, { ...opts, repoRow: 'always' })),
      // AW-14 (arch-R13a + R16): the conformance section reads the same wires the standalone
      // `/governance/claims` and `/runs/:id/events` routes serve, but run-scoped and resolved
      // deny-dominates BESIDE the QE gate — so a wiki-rule violation and an unenforced governed
      // unit both appear on the page humans actually look at.
      claims: () => adapter.listConformanceClaims(),
      // IG1-crew-2: what fenced each unit — the run's binding and the roster's seat records.
      enforcementContext: {
        bound: run.session.repo_ref !== null,
        worktree: run.session.workdir,
        extraWriteRoots: run.session.extra_write_roots ?? [],
        seatOf: (() => {
          let seats: GovernanceSeatInput[] | null = null;
          return (cli: string) => {
            if (seats === null) {
              try {
                seats = rosterWithStanding() as unknown as GovernanceSeatInput[];
              } catch {
                seats = [];
              }
            }
            return seats.find((seat) => seat.key === cli);
          };
        })(),
      },
    });
    // Only the plain run-page read is explained: a pinned QE run, a forced requirement or any tree option keeps the original body.
    return opts.forceDeclared !== undefined || opts.qeRunId !== undefined || opts.treeScoped !== undefined ? result : explainSuiteLedger(run, result);
  }

  /**
   * (crew#1950) What both the acceptance view and a delivery's QE check read of one run: the requirement, the
   * walkthroughs, the ledger's place and linkage, and the event-log loader. `repoRow`: `'always'` reads the
   * repo row (the view shows it); `'ledger'` reads it only when the ledger root needs it — a run with an
   * evidence root keeps its ledger there (crew#951, `runQeLedgerRoot`), so its check makes no `listRepos`
   * (an engine-actor round trip) at all.
   */
  async function acceptanceInputsOf(
    run: SessionView,
    opts: { qeRunId?: string; forceDeclared?: boolean; treeScoped?: boolean; repoRow: 'always' | 'ledger' },
    time: TimePart = untimed,
  ) {
    const id = run.session.id;
    // What the run must prove, from what it CONTAINS (seam X2): a plan or preset run's steps whose
    // catalog entry re-verifies evidence, a registered workflow's def, nothing for free text — and
    // an unknown run (or one the daemon cannot read) is declared and denied with the reason.
    const verifiedCatalog =
      typeof adapter.verifiedEvidenceCatalog === 'function' ? await adapter.verifiedEvidenceCatalog() : null;
    const knownCatalog = typeof adapter.catalogIds === 'function' ? await adapter.catalogIds() : null;
    // A def run is read against the defs actually registered (X-MIG M11): a run a retired built-in
    // def produced is no longer describable, so it fails closed rather than borrowing the preset's
    // shape; preset and plan runs are read from their own units.
    const read = acceptanceRequirementOf(
      run,
      typeof adapter.listRuntimeWorkflows === 'function' ? adapter.listRuntimeWorkflows() : adapter.listWorkflows(),
      verifiedCatalog,
      knownCatalog,
    );
    const requirement = opts.forceDeclared === true ? { ...read, declared: true } : read;
    // WT-W2: every walkthrough step the requirement names is resolved from its proof root and seal.
    const walkthroughs = await walkthroughAcceptance(adapter, run, requirement.phases);

    const evidenceRoot = (run.session as { evidence_root?: unknown }).evidence_root;
    let repo: RepoEntry | null = null;
    const ledgerNeedsRepo = runQeLedgerRoot({ evidence_root: evidenceRoot }, null) === null;
    if (run.session.repo_ref !== null && (opts.repoRow === 'always' || ledgerNeedsRepo)) {
      const repos = await time('qe-repo', () => adapter.listRepos());
      repo = repos.find((r) => r.id === run.session.repo_ref) ?? null;
    }

    return {
      runId: id,
      repo,
      // crew#951: a run with an evidence root keeps its QE ledger there (where its QE unit records).
      evidenceRoot: typeof evidenceRoot === 'string' ? evidenceRoot : null,
      // crew#971: QE verdicts count only for the tree they judged — this run's deliverable tree.
      // A post-hoc lift's checkout is not the engine-verified tree (codex r1 on #973): it is not
      // scoped, so every verdict of the run counts there, as before.
      deliverableTree: (() => {
        if (opts.treeScoped === false) return null;
        const t = (run.session as { verified_tree?: unknown }).verified_tree;
        return typeof t === 'string' && t !== '' ? t : null;
      })(),
      qeUnitOrds: (run.units ?? [])
        .filter((u) => (u as { qe_acceptance?: unknown }).qe_acceptance != null)
        .map((u) => u.ord),
      // crew#1560: the verdicts the engine bound on its latest QE attempt decide what counts.
      ...(() => {
        if (opts.treeScoped === false) return {};
        const t = (run.session as { verified_tree?: unknown }).verified_tree;
        const bound = engineBoundOf(run, typeof t === 'string' && t !== '' ? t : null);
        return bound === null ? {} : { engineBound: bound, engineRetiredQeRuns: engineRetiredQeRunsOf(run) };
      })(),
      requirement,
      ...(opts.qeRunId !== undefined ? { qeRunId: opts.qeRunId } : {}),
      events: (rid: string) => time('qe-events', () => adapter.runEvents(rid)),
      ...(walkthroughs.gates.length > 0 || walkthroughs.ownedByYou ? { walkthroughs } : {}),
    };
  }

  /** EX-03: the run's QE acceptance check when its contract requires `qe_acceptance`; `null` when it
   *  does not. A read that fails is a refusal naming why, never a pass. QE-IN-APP-WORKFLOWS: a
   *  decision the score WAIVED or the operator SKIPPED is satisfied without a ledger read and says
   *  which, in the decision's words; only `required` reads the ledger. */
  async function qeAcceptanceCheckFor(run: SessionView, where: 'gate' | 'post_hoc' = 'gate', time: TimePart = untimed): Promise<QeAcceptanceCheck | null> {
    const decision = qeDecisionOf(run);
    if (decision === null) return null;
    if (qeDecisionBypasses(decision)) return qeAcceptanceNotRequired(decision);
    let check: QeAcceptanceCheck;
    try {
      // (crew#1950) The ledger half only: the check reads the gate and the verdict, never the conformance claims
      // or (on a run with an evidence root) the repo row.
      const inputs = await acceptanceInputsOf(run, { forceDeclared: true, treeScoped: where === 'gate', repoRow: 'ledger' }, time);
      const { state, gate } = await time('qe-ledger', () => readAcceptanceLedger(inputs));
      check = qeAcceptanceFromView({ gate, acceptance: state !== null ? { verdict: state.verdict } : null });
    } catch (err) {
      return unreadableQeAcceptance(err);
    }
    // (wicked-core#1153, xreview) The ledger's PASS counts only beside the ENGINE's bound review: a
    // PASS some other writer put in the ledger (the QE executor's own, say) while the isolated
    // reviewer's verdict could not be bound is no acceptance. The latest QE unit's record speaks;
    // an engine that keeps none leaves the ledger's word.
    const review = engineQeReviewOf(run);
    if (check.satisfied && review !== null && review.outcome !== 'pass') {
      return {
        ...check,
        satisfied: false,
        reason: `the isolated QE review did not bind a PASS (${review.outcome}${review.reason ? `: ${review.reason}` : ''}); a PASS in the ledger without it does not count`,
      };
    }
    return check;
  }

  /** (crew#1560) The verdict the engine bound on the latest attempt of EVERY unit it runs its isolated
   *  QE reviewer for (the units carrying a QE ledger root): the bound QE run and the session nonce of
   *  the reviewer turn whose verdict it bound — or `null` (no cut, today's reading) when any such unit
   *  has no bound record, its record judged a tree other than the deliverable tree, or no unit runs a
   *  reviewer at all. */
  function engineBoundOf(run: SessionView, deliverableTree: string | null): EngineBoundVerdict[] | null {
    const out: EngineBoundVerdict[] = [];
    for (const u of [...(run.units ?? [])].sort((a, b) => a.ord - b.ord)) {
      const unit = u as { qe_ledger_root?: unknown; qe_review?: { qe_run_id?: unknown; tree?: unknown; attempts?: unknown } | null };
      if (typeof unit.qe_ledger_root !== 'string' || unit.qe_ledger_root === '') continue;
      const r = unit.qe_review;
      if (r === undefined || r === null) return null;
      if (typeof r.qe_run_id !== 'string' || r.qe_run_id === '') return null;
      if (deliverableTree !== null && r.tree !== deliverableTree) return null;
      const attempts = Array.isArray(r.attempts) ? (r.attempts as Array<{ status?: unknown; session?: unknown }>) : [];
      const turn = [...attempts].reverse().find((a) => a.status === 'verdict');
      if (turn === undefined || typeof turn.session !== 'string' || turn.session === '') return null;
      out.push({ qeRunId: r.qe_run_id, session: turn.session });
    }
    return out.length > 0 ? out : null;
  }

  /** (crew#1560) The QE runs a "redo the QE check" retired on the run's reviewer units, and when
   *  (`units[].qe_redos[]` `qe_run_id`, `at`): verdicts recorded on them before the redo are superseded. */
  function engineRetiredQeRunsOf(run: SessionView): Array<{ qeRunId: string; at: number }> {
    const out: Array<{ qeRunId: string; at: number }> = [];
    for (const u of run.units ?? []) {
      const unit = u as { qe_ledger_root?: unknown; qe_redos?: unknown };
      if (typeof unit.qe_ledger_root !== 'string' || unit.qe_ledger_root === '') continue;
      for (const r of Array.isArray(unit.qe_redos) ? (unit.qe_redos as Array<{ qe_run_id?: unknown; at?: unknown }>) : []) {
        if (typeof r.qe_run_id === 'string' && r.qe_run_id !== '' && typeof r.at === 'number' && Number.isFinite(r.at)) {
          out.push({ qeRunId: r.qe_run_id, at: r.at });
        }
      }
    }
    return out;
  }

  /** The engine's isolated QE review record on the run's latest QE unit (`units[].qe_review`, the
   *  unit's last attempt), or `null` when the engine kept none. */
  function engineQeReviewOf(run: SessionView): { outcome: string; reason: string } | null {
    let latest: { ord: number; review: { outcome: string; reason: string } } | null = null;
    for (const u of run.units ?? []) {
      const r = (u as { qe_review?: { outcome?: unknown; reason?: unknown } | null }).qe_review;
      if (r === undefined || r === null || typeof r.outcome !== 'string') continue;
      if (latest === null || u.ord > latest.ord) {
        latest = { ord: u.ord, review: { outcome: r.outcome, reason: typeof r.reason === 'string' ? r.reason : '' } };
      }
    }
    return latest?.review ?? null;
  }

  /**
   * The run's OPEN gate, resolved the way `GET /runs/:id/gate` serves it: the cache, else a read of
   * the record (`readOpenGate`) adopted into the cache only once it completes with no live gate
   * event of the run's having landed meanwhile — `GateCache.resolve` re-runs a read one did
   * overlap, because neither side of such an overlap is known to be the newer (crew#1083 review).
   * The caller has already checked `awaiting_human`. `null` = the record holds no open gate;
   * `'no-log'` = this build cannot read the log, so nothing can be said; `'unstable'` = live gate
   * events kept landing while the record was read, so nothing was verified (retry).
   */
  /** (crew#1950) The parts of each gate hydration, keyed by the cache's own promise for it (one per hydration), so
   *  every GET that waits on it (whoever started it, a POST decision too) names that hydration's parts and no other's. */
  const hydrationParts = new WeakMap<Promise<GateResolution>, GateReadTimer>();
  async function resolveOpenGate(id: string, timer?: GateReadTimer): Promise<GateResolution> {
    // A fresh timer per hydration this call starts, kept across that hydration's re-reads.
    let started: GateReadTimer | undefined;
    const resolution = gateCache.resolve(id, () => {
      started ??= new GateReadTimer();
      return readOpenGate(id, started.time);
    });
    // The hydration this call started or joined, known synchronously (`resolve` starts or finds it before its first
    // await); none when the cache served the gate.
    const hydration = gateCache.inflightOf(id);
    if (hydration !== undefined && started !== undefined && !hydrationParts.has(hydration)) hydrationParts.set(hydration, started);
    const parts = hydration === undefined ? undefined : hydrationParts.get(hydration);
    try {
      return await resolution;
    } finally {
      if (parts !== undefined) timer?.absorb(parts);
    }
  }

  /**
   * One read of the run's open gate from the record: the engine's durable `interaction_requests`
   * row (DES-PROJECT-001 §5.3), enriched from the event log, else the event-log replay for engines
   * predating the table. Never consults the cache — `GateCache.resolve` owns that, and runs this
   * again when a live gate event overlaps it.
   */
  async function readOpenGate(id: string, time: TimePart = untimed): Promise<GateRead> {
    // (crew#1950) Its own record and event-log reads are timed apart from the resolve that holds them.
    const recorded = await time('record', () => recordedOpenGate(id));
    if (recorded?.state === 'ambiguous') return 'ambiguous';
    if (recorded?.state === 'open') {
      const durableGate = recorded.row;
      // This path builds the entry inline (not through `fold`), so it must run the SAME refusal
      // detection (issue #419) — otherwise a gate served from the durable row after a restart would
      // silently drop the warning that the live/replay paths carry.
      const refusal = detectRefusal(durableGate.prompt);
      const gateKind = typeof durableGate['gate_kind'] === 'string' && durableGate['gate_kind'] !== '' ? durableGate['gate_kind'] : undefined;
      const ord = recorded.ord;
      // Issue #969: the row has no `choices`/`recommended`, so they come from the newest
      // `awaitingHuman` for this ord in the event log. A log this build cannot read (null, or a read
      // that throws) leaves both out — the gate is still served, just without the offered answers.
      const events = await time('events', () => adapter.runEvents(id)).catch(() => null);
      const at = lastIndexOf(events, (e) => e.type === 'awaitingHuman' && e.session === id && e.ord === ord);
      // crew#2044: records lost after that frame may hold a newer opening with other answers: they are left out too.
      const frame = at >= 0 && lostAfter(events, at).length === 0 ? events![at] : undefined;
      return {
        ord,
        prompt: durableGate.prompt,
        lifecycle: 'open' as const,
        receivedAt: new Date(durableGate.created_at).toISOString(),
        ...(refusal !== undefined ? { refusal } : {}),
        ...(gateKind !== undefined ? { gateKind } : {}),
        ...(frame !== undefined ? offeredChoices(frame) : {}),
        // (crew#1698) The opening the record shows: the row's `gate_seq` only, the one an answer is checked
        // against (a frame's beside an unnumbered row would be an opening no answer could name).
        ...((): { gateSeq?: number } => {
          const seq = gateSeqOf(durableGate['gate_seq']);
          return seq !== undefined ? { gateSeq: seq } : {};
        })(),
      };
    }
    // A partial-stub adapter (tests) without the reader is an engine that cannot read the log.
    if (typeof adapter.runEvents !== 'function') return 'no-log';
    // crew#2024: a log the engine cannot vouch for THROWS (`RunHistoryUnreadable`): the cache adopts nothing, and each
    // reader answers "cannot tell" (GET 503, a decision refused), never "no gate".
    const events = await time('events', () => readRunHistory(id, (rid) => adapter.runEvents(rid)));
    if (events === null) return 'no-log';
    // crew#2044: records lost after the newest gate frame (the whole log when there is none) may be the open gate or its
    // answer: "cannot tell" (`RunHistoryLost`, the same path as an unreadable log), never a replayed guess.
    wholeFrom(id, events, lostAfter(events, lastIndexOf(events, (e) => e.type === 'awaitingHuman')));
    return replayOpenGate(id, events) ?? null;
  }

  /**
   * The engine's durable record of the run's open gate: ONE reading of its open `interaction_requests`
   * gate rows, which `GET /runs/:id/gate` serves and every decision path is judged by (crew#1083
   * round 5 — GET once took the first row while POST took the newest). `null` = this engine keeps
   * no rows. Rows that disagree on the ord are `ambiguous`: the record cannot say which gate is
   * open, and says so. Agreeing rows — one, or several: the engine can hold a keyed plan_approval
   * gate whose publisher was lost plus the unkeyed team_transport row boot recovery writes for the
   * same ord (wicked-core team_gate.rs) — are `open` at that ord, and the row read is the newest
   * by `created_at`.
   */
  async function recordedOpenGate(id: string): Promise<RecordedOpenGate | null> {
    if (typeof adapter.interactionRequests !== 'function') return null;
    const rows = await adapter.interactionRequests(id, 'open');
    if (rows === null) return null;
    const gates = rows.filter((r) => r.kind === 'gate');
    if (gates.length === 0) return { state: 'none' };
    const ords = [...new Set(gates.map((r) => r.ord ?? 0))].sort((a, b) => a - b);
    if (ords.length > 1) return { state: 'ambiguous', ords };
    const at = (r: InteractionRequest): number => new Date(r.created_at as string | number).getTime() || 0;
    const row = gates.reduce((a, b) => (at(b) >= at(a) ? b : a));
    return { state: 'open', ord: ords[0]!, row, gateKind: openGateKind(gates.map((r) => r['gate_kind']), row['gate_kind']) };
  }

  /**
   * The gate a decision answers, judged by the record (crew#1083 rounds 3–5) — the one check every
   * gate-confirming path makes, inside {@link decideExclusively}, before its delivery checks and its
   * confirm: `POST /runs/:id/gate` and standing orders (through `decideGate`), a gated
   * `POST /runs/:id/resume`, a gated `POST /runs/:id/reassign`. The record's open gate, never the
   * cache's: after a confirm the cache can still hold the answered gate until its `resumed` frame is
   * pumped, and a decision judged by it would answer the next gate with the last one's checks.
   *
   * - The record is ambiguous (open rows disagree on the ord) → 409 `gate_unknown`.
   * - It shows a gate open: a decision naming another ord → 409 `gate_changed` with `openOrd`;
   *   otherwise the gated unit is that gate's, and the prompt and kind are its row's.
   * - It shows none (or the engine keeps no rows): a decision naming its ord → 409 `gate_unknown`.
   *   A decision without one keeps the pre-table resolution (the cache, then the log, then the
   *   cursor unit) — an engine, or a run, older than the table.
   */
  async function gateForDecision(
    run: SessionView,
    namedOrd: number | undefined,
    actor: import('../core/types.js').Actor,
    opts: { declining?: boolean; versioned?: boolean; gateSeq?: number } = {},
  ): Promise<{ refusal: { code: number; body: unknown } } | { ord: number | undefined; gated: WorkUnit | undefined; prompt: string | undefined; gateKind: string | undefined; gateSeq?: number }> {
    const decided = await gateOfRecord(run, namedOrd, opts.gateSeq);
    // (crew#1323) Every APPROVING path is judged here, so none lets a non-human approve an install on this host.
    // Declining stays open.
    if (!('refusal' in decided) && opts.declining !== true) {
      const consent = consentRefusal(actor, decided.gateKind, decided.gated?.['gate']);
      if (consent !== null) {
        const ord = decided.ord ?? decided.gated?.ord;
        audit.record('gate.consent_refused', actor, {
          runId: run.session.id,
          detail: { reason: 'human_operator_only', ...(ord !== undefined ? { ord } : {}), gateKind: decided.gateKind ?? null },
        });
        return { refusal: { code: 403, body: consent } };
      }
    }
    // DES-CATALOG-002 §4.6 (codex r1): a plan held for a run launched from a chat proposal is approved only by an
    // answer bound to its version (`POST /runs/:id/gate` with `planRev`); every other approving path (a gated resume or
    // reassign, a plan edit at the gate, a standing order) is refused there. Declining stays open.
    if (!('refusal' in decided) && opts.declining !== true && opts.versioned !== true && decided.gateKind === 'plan_approval'
      && runTimingIndex.fromProposalOf(run.session.id) !== undefined) {
      return { refusal: { code: 409, body: {
        code: 'gate_changed',
        error: 'This plan was started from a chat proposal: approve it through its gate with the plan version you read (planRev).',
        ...(await currentPlanOf(run.session.id, false)),
      } } };
    }
    // crew#1157: every APPROVING path (the gate route, standing orders, a gated resume or reassign, a
    // plan edit at the gate, the next message of a chat) is judged here, so no path approves a held
    // plan change on an analysis or delivering chat run. Declining stays open.
    if (!('refusal' in decided) && opts.declining !== true) {
      const chatRefusal = chatPlanRefusal(run.session.id, { gateKind: decided.gateKind });
      if (chatRefusal !== null) return { refusal: chatRefusal };
    }
    return decided;
  }

  async function gateOfRecord(
    run: SessionView,
    namedOrd: number | undefined,
    namedSeq?: number,
  ): Promise<{ refusal: { code: number; body: unknown } } | { ord: number | undefined; gated: WorkUnit | undefined; prompt: string | undefined; gateKind: string | undefined; gateSeq?: number; recorded?: true }> {
    const id = run.session.id;
    const unitAt = (ord: number): WorkUnit | undefined => (run.units ?? []).find((u) => u.ord === ord);
    const unknown = (why: string) => ({ refusal: { code: 409, body: { error: `Gate unknown: ${why} — refresh and decide again.`, code: 'gate_unknown' } } });
    const recorded = await recordedOpenGate(id);
    if (recorded?.state === 'ambiguous') {
      return unknown(`the engine's record shows gates open before units ${recorded.ords.join(' and ')} on this run, so the daemon cannot tell which one a decision answers`);
    }
    if (recorded?.state === 'open') {
      if (namedOrd !== undefined && namedOrd !== recorded.ord) {
        return { refusal: { code: 409, body: {
          error:
            `Gate changed: this decision was made on the gate before unit ${namedOrd}, but the open gate `
            + `is before unit ${recorded.ord} — it was answered or replaced. Read the open gate before deciding.`,
          code: 'gate_changed',
          openOrd: recorded.ord,
        } } };
      }
      // (core#1808) Which opening of the gate the record shows: a `use_stand_ins` answer names it to the engine.
      const seq = recorded.row['gate_seq'];
      const openSeq = typeof seq === 'number' && Number.isInteger(seq) && seq > 0 ? seq : undefined;
      // (crew#1698) An answer naming another opening of this gate (closed and re-opened since, same ord too).
      if (namedSeq !== undefined && namedSeq !== openSeq) {
        return openSeq === undefined
          ? unknown(`this decision names opening ${namedSeq} of the gate before unit ${recorded.ord}, but the engine's record does not number its openings`)
          : { refusal: { code: 409, body: {
            error: `Gate changed: this decision was made on an earlier opening of the gate before unit ${recorded.ord} (opening ${namedSeq}; open now: ${openSeq}). Read the open gate before deciding.`,
            code: 'gate_changed',
            openOrd: recorded.ord,
            openGateSeq: openSeq,
          } } };
      }
      return {
        ord: recorded.ord,
        gated: unitAt(recorded.ord),
        prompt: recorded.row.prompt,
        gateKind: recorded.gateKind,
        ...(openSeq !== undefined ? { gateSeq: openSeq } : {}),
        recorded: true,
      };
    }
    if (namedOrd !== undefined || namedSeq !== undefined) {
      return unknown(
        `this decision names the gate${namedOrd !== undefined ? ` before unit ${namedOrd}` : ` opening ${namedSeq ?? ''}`}, but the engine's record `
        + `${recorded === null ? 'keeps no durable gate row' : 'shows no open gate'} for this run, so the daemon cannot confirm the named one`,
      );
    }
    let open: GateResolution | null;
    try {
      open = await resolveOpenGate(id);
    } catch (err) {
      // crew#2024: the log cannot be read now, so the cursor unit below would be a guess: refused, retryable.
      if (err instanceof RunHistoryUnreadable) return { refusal: { code: 503, body: gateHistoryUnreadableBody(err) } };
      open = null;
    }
    if (isOpenGate(open)) {
      // (crew#1698, codex delta) No open durable row: no opening is bound (only a row the addon wrote numbers one, and
      // only an addon that writes `gate_seq` takes the expectation), whatever a cached or logged frame says.
      return { ord: open.ord, gated: unitAt(open.ord), prompt: open.prompt, gateKind: open.gateKind };
    }
    const gated = [...(run.units ?? [])].sort((a, b) => a.ord - b.ord)[run.session.unit_ix];
    return { ord: undefined, gated, prompt: undefined, gateKind: undefined };
  }

  /**
   * The checks an APPROVE that runs the deliver unit must pass — the ONE place for both gate paths
   * (`POST /runs/:id/gate`, standing orders, and a gated `POST /runs/:id/resume`): the delivery
   * freeze (idea 15), and wicked-core#850 EX-03 — a run whose contract requires QE acceptance
   * delivers only on an attributed PASS. A refusal leaves the gate open.
   */
  async function deliverApprovalRefusal(
    run: SessionView,
    deliverUnit: WorkUnit,
    /** (j4-gates) The operator's QE skip this approve carries (`action: 'skip_qe'`, its reason). */
    skipQeReason?: string,
    /** (crew#1950) The QE check of THIS run snapshot, when the caller already reads it (GET /runs/:id/gate's one per request). */
    qeCheck: (run: SessionView) => Promise<QeAcceptanceCheck | null> = qeAcceptanceCheckFor,
  ): Promise<{ refusal: { code: number; body: unknown } } | { qeAcceptance: QeAcceptanceCheck | null }> {
    if (deliveryFreeze.state().frozen) return { refusal: { code: 409, body: frozenRefusal(deliveryFreeze.state()) } };
    // (j4-gates) An explicit operator skip at THIS gate, on a run whose QE acceptance is still
    // required: the delivery goes without a ledger PASS, and its check says so in the skip's own
    // words — the engine records the same decision with the confirm (or refuses it, 409, gate open).
    const decision = qeDecisionOf(run);
    if (skipQeReason !== undefined && decision !== null && !qeDecisionBypasses(decision)) {
      return { qeAcceptance: qeAcceptanceSkippedAtGate(skipQeReason) };
    }
    const qeAcceptance = await qeCheck(run);
    if (qeAcceptance !== null && !qeAcceptance.satisfied) {
      return { refusal: { code: 409, body: qeAcceptanceRefusal(run.session.id, qeAcceptance, receiptOf(deliverUnit), 'gate') } };
    }
    return { qeAcceptance };
  }

  /** Per run: the tail of the decisions queued by {@link decideExclusively}. Never rejects. */
  const gateDecisionTails = new Map<string, Promise<unknown>>();
  // (crew#1950) At most one engine gateActions read running per run's open gate; GET /runs/:id/gate requests that arrive
  // while it runs share the next one.
  const gateActionReads = new SharedGateReads<Awaited<ReturnType<NonNullable<CoreAdapter['gateActions']>>>>((runId) => gateCache.revisionOf(runId));

  /**
   * Run `fn` alone for the run (crew#1083 round 4; the `McpPolicies.exclusive` pattern of #1082):
   * after every earlier decision for the same run has settled, and before any later one starts.
   * Every confirming path reads the record and checks delivery under this lock. When supported,
   * operator confirms carry a resolved gate ord for the engine to check. A body ord also binds
   * a queued decision to the gate the operator saw. The watchdog shares the lock and re-reads
   * the cursor before reassigning, so it cannot re-seat a unit between these checks and confirm.
   */
  function decideExclusively<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    // (crew#1950) Once a decision settles, no gate read begun before it is shared with a later request.
    const result = (gateDecisionTails.get(runId) ?? Promise.resolve()).then(fn).finally(() => gateActionReads.decided(runId));
    const tail = result.catch(() => undefined);
    gateDecisionTails.set(runId, tail);
    void tail.then(() => {
      if (gateDecisionTails.get(runId) === tail) gateDecisionTails.delete(runId);
    });
    return result;
  }

  /**
   * crew#1157 / crew#1259: an analysis or delivering ask-path chat's run never takes on work. Its seat is told not to
   * propose any, but a `PLAN+` line in an answer would still hold a creator addition at a
   * `plan_approval` gate; approving it (or approving with an edited plan) would let the run write.
   * Refused here, for every decision path, by the durable launch record: declining stays allowed.
   */
  function chatPlanRefusal(
    runId: string,
    held: { gateKind?: string | undefined; plan?: { steps: ReadonlyArray<{ catalog: string; id?: string | undefined; [k: string]: unknown }> } | undefined },
  ): { code: number; body: unknown } | null {
    const workflow = runTimingIndex.chatWorkflowOf(runId);
    const deliveringChat = workflow === undefined && runTimingIndex.isAskPath(runId) && runTimingIndex.launchDeliverFor(runId) === 'pr';
    if (workflow === undefined && !deliveringChat) return null;
    // A held plan change (the gate the engine opens on a `PLAN+` line), or a plan edit with any step
    // that could write (the same read-only predicate the chat open applies to the workflow).
    const writes = held.plan?.steps.some((s) => writeCapableStep(s) !== null) === true;
    if (held.gateKind !== 'plan_approval' && !writes) return null;
    if (deliveringChat) return {
      code: 409,
      body: {
        code: 'chat_build_needs_job',
        error: `run ${runId}: the chat's run has no QE acceptance, so it cannot take on a change it would deliver. ` +
          'Decline it here and start a job (a feature or bug job runs QE acceptance before its pull request).',
      },
    };
    return {
      code: 409,
      body: {
        code: 'analysis_read_only',
        error:
          `run ${runId} is an analysis (${workflow}): it answers questions and changes nothing, so it cannot take on ` +
          'the work its answer proposed. Decline it here, and start a job for the change.',
      },
    };
  }

  /** (wicked-core#1683) The open steering rules a noted Land at this gate would skip (the engine's listed approve with
   *  `noteIntent: 'skip_rules'`); `[]` when it skips none (or the engine predates the list); `null` when the list could
   *  not be read. */
  async function landSkipsRules(id: string): Promise<string[] | null> {
    if (typeof adapter.gateActions !== 'function') return [];
    try {
      const listed = await adapter.gateActions(id);
      return listed?.actions.find((a) => a.action === 'approve' && a.noteIntent === 'skip_rules')?.rules ?? [];
    } catch {
      return null;
    }
  }

  /** Approving a rule or a memory is a person's act: an automated account must not change the rules it is judged by.
   *  Null for a person (local mode included). Filing and rejecting stay open; crew's own landings do not come this way. */
  function proposalApproveRefused(actor: Actor): { error: string; code: string } | null {
    return actor.kind === 'human' ? null
      : { error: `a rule or a memory is approved by a person; you are ${actor.kind}/${actor.trust}`, code: 'proposal_approve_human_only' };
  }

  /** Whether approving `run`'s open gate lands its drafted rules (`landSteeringProposal`'s own test: propose has run). */
  function approveLandsRules(run: SessionView): boolean {
    return isSteeringAuthorRun(run) && proposeUnitOf(run) !== null;
  }

  /**
   * THE gate decision path. `POST /runs/:id/gate` answers with it, and so does a standing order
   * (behaviour 10) — the same awaiting check, the same ord check and 409 `gate_changed` /
   * `gate_unknown`, the same `confirmGate`, the same `gate.decided` audit. There is no side path:
   * an order is just another actor, named on the audit line (`extraDetail.standingOrder`). One
   * decision at a time per run ({@link decideExclusively}).
   */
  async function decideGate(
    id: string,
    decision: unknown,
    actor: import('../core/types.js').Actor,
    extraDetail: Record<string, unknown> = {},
  ): Promise<{ code: number; body: unknown }> {
    const parsed = GateSchema.safeParse(decision);
    if (!parsed.success) {
      return { code: 400, body: invalidBody(parsed.error, 'Invalid request body') };
    }
    // (crew#1323) An edited plan may not name a program to run on this host unless a person sends it.
    const program = parsed.data.plan !== undefined ? planProgramRefusal(actor, parsed.data.plan.steps) : null;
    if (program !== null) return { code: 403, body: program };
    // (studio#923) Skipping QE acceptance is the human operator's call alone: a seat's token, a
    // standing order or any other non-human actor is refused before anything is read, and the
    // attempt is audited. The engine records WHO skipped it from the same actor (recordGateActor).
    // (DES-RULE-CHECK-001 S2) …and so is skipping a steering rule no judge ruled on.
    if (parsed.data.action === SKIP_RULES_ACTION && !isHumanOperator(actor)) {
      audit.record('gate.skip_rules_refused', actor, {
        runId: id,
        detail: { reason: 'human_operator_only', ...(parsed.data.ord !== undefined ? { ord: parsed.data.ord } : {}) },
      });
      return {
        code: 403,
        body: {
          error: `only a human operator can skip a steering rule (you are ${actor.kind}/${actor.trust})`,
          code: 'human_operator_only',
        },
      };
    }
    // (DES-STANDIN-001 §3.8) Consent to stand-ins is a person's: a seat's token or a standing order is refused.
    if (parsed.data.action === USE_STAND_INS_ACTION && !isHumanOperator(actor)) {
      audit.record('gate.stand_ins_refused', actor, {
        runId: id,
        detail: { reason: 'human_operator_only', ...(parsed.data.ord !== undefined ? { ord: parsed.data.ord } : {}) },
      });
      return {
        code: 403,
        body: { error: `only a person can consent to stand-in checks (you are ${actor.kind}/${actor.trust})`, code: 'human_operator_only' },
      };
    }
    if (parsed.data.action === SKIP_QE_ACTION && !isHumanOperator(actor)) {
      audit.record('gate.skip_qe_refused', actor, {
        runId: id,
        detail: { reason: 'human_operator_only', ...(parsed.data.ord !== undefined ? { ord: parsed.data.ord } : {}) },
      });
      return {
        code: 403,
        body: {
          error: `only a human operator can skip QE acceptance (you are ${actor.kind}/${actor.trust})`,
          code: 'human_operator_only',
        },
      };
    }
    return decideExclusively(id, async () => {
      const run = await adapter.runView(id);
      if (!run) return { code: 404, body: { error: 'Run not found' } };
      if (run.session.status !== 'awaiting_human') {
        return { code: 409, body: { error: `Run is not awaiting a human gate (status: ${run.session.status})` } };
      }
      // Decision integrity (api-types 0.44.0; crew#1083 rounds 3–5): the gate this decision answers
      // is the RECORD's — read first thing inside the lock, so the gated unit and its delivery
      // checks below are the ones the record confirms ({@link gateForDecision}).
      const decided = await gateForDecision(run, parsed.data.ord, actor, { declining: !parsed.data.approve, versioned: true, ...(parsed.data.gateSeq !== undefined ? { gateSeq: parsed.data.gateSeq } : {}) });
      if ('refusal' in decided) {
        const r = decided.refusal.body as { code?: unknown } | undefined;
        return r?.code === 'gate_changed' ? { code: decided.refusal.code, body: { ...(await currentPlanOf(id, false)), ...(r as object) } } : decided.refusal;
      }
      // Approving a draft of rules is approving the rules.
      const draftRefused = parsed.data.approve && approveLandsRules(run) ? proposalApproveRefused(actor) : null;
      if (draftRefused !== null) return { code: 403, body: draftRefused };
      if (parsed.data.action === USE_STAND_INS_ACTION) {
        return useStandInsAtGate(id, decided, parsed.data.scope ?? 'job', actor, parsed.data.input, extraDetail);
      }
      // (wicked-core#1683) A noted Land that skips open steering rules is the same human-only
      // decision as skip_rules. Read its rules under the decision lock and keep them for the audit.
      const landNote = parsed.data.amend?.trim() ?? '';
      const landRules = parsed.data.approve && (parsed.data.action === undefined || parsed.data.action === 'approve')
        && landNote !== '' && decided.gateKind === 'review_adjudication'
        ? await landSkipsRules(id) : [];
      // A seat or a standing order is never let through on an unread list: it may be the skip it must not make.
      if (landRules === null && !isHumanOperator(actor)) {
        return { code: 503, body: { error: 'the gate\'s answers could not be read, so this Land could not be checked for a rule skip; read the gate and answer again', retryable: true } };
      }
      if (landRules !== null && landRules.length > 0 && !isHumanOperator(actor)) {
        audit.record('gate.skip_rules_refused', actor, {
          runId: id,
          detail: { reason: 'human_operator_only', ...(decided.gated !== undefined ? { ord: decided.gated.ord } : {}) },
        });
        return {
          code: 403,
          body: {
            error: `only a human operator can skip a steering rule (you are ${actor.kind}/${actor.trust}): landing with a note here skips ${landRules.join(', ')}`,
            code: 'human_operator_only',
          },
        };
      }
      // DES-CATALOG-002 §4.6: a plan-gate answer is bound to the plan on screen. A run launched from a chat proposal
      // REQUIRES `planRev` there, whichever client answers; a send-back needs it on any run. The engine compares it
      // (and `ord`) inside its own serialized decision, so a re-plan landing after this read still loses.
      if (decided.gateKind === 'plan_approval') {
        const fromProposal = runTimingIndex.fromProposalOf(id);
        // A Reject cancels the run whatever revision it holds, so only an approving answer or a send-back needs it.
        const bindsPlan = parsed.data.approve || parsed.data.action === 'request_changes';
        if (parsed.data.planRev === undefined && fromProposal !== undefined && bindsPlan) {
          return { code: 409, body: {
            code: 'gate_changed',
            error: 'Gate changed: this run was started from a chat proposal, so a plan answer must name the plan version it was made on (planRev). Read the plan again and answer it.',
            ...(await currentPlanOf(id)),
          } };
        }
        if (parsed.data.planRev !== undefined && !adapterSupportsPlanSendBack()) {
          return { code: 501, body: { error: 'Answering a plan by its version needs a wicked-core-ts that checks it (Core.supportsPlanSendBack); upgrade the engine' } };
        }
      } else if (parsed.data.planRev !== undefined) {
        return { code: 409, body: { code: 'gate_changed', error: 'Gate changed: this answer names a plan version, but the open gate is not a plan approval. Read the gate again.', ...(await currentPlanOf(id)) } };
      }
      // (crew#1139) A note on a plan approval needs an engine that lands it. An older one refuses it with
      // words that predate notes ("send the edited steps"), so the daemon says what to do instead.
      if (
        parsed.data.approve && decided.gateKind === 'plan_approval' && (parsed.data.amend ?? '').trim() !== ''
        && !(typeof adapter.supportsPlanGateNote === 'function' && adapter.supportsPlanGateNote())
      ) {
        return { code: 501, body: { error: message(new PlanGateNoteUnsupportedError()) } };
      }
      const chatRefusal = parsed.data.approve ? chatPlanRefusal(id, { plan: parsed.data.plan }) : null;
      if (chatRefusal !== null) return chatRefusal;
      // The gated unit and its receipt as it stands when the person decides (wicked-core#850: every
      // gate answer carries it). An APPROVE that would run the deliver unit passes the delivery
      // checks first.
      const gated = decided.gated;
      const assurance = receiptOf(gated);
      let deliveryCheck: { qeAcceptance: QeAcceptanceCheck | null } | undefined;
      if (parsed.data.approve && gated !== undefined && isDeliverUnit(gated)) {
        const refused = await deliverApprovalRefusal(
          run,
          gated,
          parsed.data.action === SKIP_QE_ACTION ? parsed.data.amend : undefined,
        );
        if ('refusal' in refused) return refused.refusal;
        deliveryCheck = { qeAcceptance: refused.qeAcceptance };
      }
      // The steering-author landing (crew#388): decided — and the gate prompt captured — BEFORE
      // the confirm, because a terminal-phase approve prunes the gate cache and moves the run out
      // of `awaiting_human`. The landing itself runs AFTER a successful approve only. The run is
      // classified by its recorded name (seam X2), so a partial-stub adapter with no registry cannot
      // 500 the legacy gate path here. The prompt is the record's row (agy, round 4): the cache
      // holds nothing after a restart and another gate's words after a late frame.
      const steeringPropose =
        parsed.data.approve && isSteeringAuthorRun(run);
      const gatePrompt = steeringPropose ? decided.prompt : undefined;
      // DES-LEARN §3.1: `keepRules` names drafted rules: on a steering-author propose gate only, and only
      // ids of THIS draft. A draft that changed since the person read it is a 409, the gate left open.
      let keptSnapshot: SteeringProposalSnapshot | undefined;
      if (parsed.data.keepRules !== undefined) {
        const draft = steeringPropose && atProposeGate(run) ? await draftedSteeringRules(adapter, run, gatePrompt) : null;
        if (draft === null || 'unreadable' in draft) {
          return { code: 409, body: { error: 'keepRules answers a steering-author propose gate with a readable draft; this gate has none', code: 'no_draft' } };
        }
        const ids = new Set(draft.rules.map((r) => r.id));
        const unknown = parsed.data.keepRules.filter((k) => !ids.has(k));
        if (unknown.length > 0) {
          return { code: 409, body: { error: `the draft changed since it was read (no drafted rule ${unknown.join(', ')}): read it again`, code: 'draft_changed' } };
        }
        keptSnapshot = draft.snapshot;
      }
    try {
        // All five positionals, explicit `undefined` for the absent ones (DES-L1 PR-2; the
        // gate-arms tripwire pins the arity). An engine refusal (no creator to send back to,
        // an engine older than the arm) surfaces as the existing 409 below.
        // (operator ruling 2026-10-11) WHO answered: the adapter hands it to the engine with this
        // confirm, which records it as the judge when this approve answers a `judge_unavailable`
        // gate ("judged by operator").
        adapter.recordGateActor?.(id, `${actor.id} (${actor.kind})`);
        const expect = parsed.data.planRev !== undefined
          ? { ...expectFor(decided.ord, decided.gateSeq), planRev: parsed.data.planRev }
          : expectFor(decided.ord, decided.gateSeq);
        const confirmArgs: Parameters<CoreAdapter['confirmGate']> = [
          id,
          parsed.data.approve,
          // (DES-RULE-CHECK-001 S2) The engine takes a rule skip's reasons in `amend` as JSON.
          parsed.data.action === SKIP_RULES_ACTION ? skipRulesAmend(parsed.data.skipRules ?? []) : parsed.data.amend,
          parsed.data.action,
          parsed.data.amendScope,
          parsed.data.plan !== undefined ? toLaunchPlan(parsed.data.plan) : undefined,
        ];
        if (expect !== undefined) confirmArgs.push(expect);
        const status = await adapter.confirmGate(...confirmArgs);
        // WHO approved/rejected — the gate-decision audit (task #88). The engine
        // records THAT the gate resolved (interaction_requests / gateDecided);
        // only this HTTP layer knows the authenticated principal behind it.
        // (studio#923) The QE skip's own audit line, beside `gate.decided`: who skipped QE on which
        // run and gate, and why.
        if (parsed.data.action === SKIP_QE_ACTION) {
          audit.record('gate.qe_skipped', actor, {
            runId: id,
            detail: { reason: parsed.data.amend ?? '', ...(gated !== undefined ? { ord: gated.ord } : {}), status },
          });
        }
        // (DES-RULE-CHECK-001 S2) Each skipped rule with its reason, on its own audit line.
        if (parsed.data.action === SKIP_RULES_ACTION) {
          audit.record('gate.rules_skipped', actor, {
            runId: id,
            detail: { skips: parsed.data.skipRules ?? [], ...(gated !== undefined ? { ord: gated.ord } : {}), status },
          });
        }
        if (landRules !== null && landRules.length > 0) {
          audit.record('gate.rules_skipped', actor, {
            runId: id,
            detail: { skips: landRules.map((id) => ({ id, reason: landNote })), ...(gated !== undefined ? { ord: gated.ord } : {}), status, land: true },
          });
        }
        audit.record('gate.decided', actor, {
          runId: id,
          detail: {
            approve: parsed.data.approve,
            choice: parsed.data.action ?? (parsed.data.approve ? 'approve' : 'reject'),
            ...(parsed.data.amend !== undefined ? { amend: parsed.data.amend } : {}),
            ...(parsed.data.action !== undefined ? { action: parsed.data.action } : {}),
            ...(parsed.data.amendScope !== undefined ? { amendScope: parsed.data.amendScope } : {}),
            ...(parsed.data.plan !== undefined ? { planSteps: parsed.data.plan.steps.length } : {}),
            ...(parsed.data.ord !== undefined ? { ord: parsed.data.ord } : {}),
            ...(parsed.data.planRev !== undefined ? { planRev: parsed.data.planRev } : {}),
            ...(parsed.data.input !== undefined ? { input: parsed.data.input } : {}),
            ...extraDetail,
            status,
          },
        });
        // DC-S4a host: the gate note (amend / request_changes text) — a bare approve or reject is a
        // `choice`. Post-commit, off the request path; a non-human actor (a standing order) records nothing.
        if (decisions !== null) {
          decisions.track(ingestDecision(decisions, {
            host: 'gate',
            actor,
            words: parsed.data.amend ?? '',
            choice: parsed.data.action ?? (parsed.data.approve ? 'approve' : 'reject'),
            projectId: projects.index.projectOf(id) ?? null,
            runId: id,
            ...(parsed.data.ord !== undefined ? { ord: parsed.data.ord } : {}),
          }));
        }
        // APPROVE of the steering-author propose gate = the doctrine's landing moment: the
        // approved proposal is written to the governance store with `provenance.source: "chat"`,
        // audited per rule, idempotent on replay, and LOUD on failure — the response carries the
        // outcome either way, so the studio can show "landed PAT-101" or the explicit error
        // instead of the silent no-op crew#388 recorded. An approve WITH an amend note still
        // lands the proposal UNCHANGED: the amend steers the RUN's continuation, not the rule
        // text (an operator who wants different rules rejects and re-authors). A reject lands
        // nothing — the run cancels and the proposal stays an artifact.
        const landing = steeringPropose
          ? await landSteeringProposal({ adapter, audit, actor }, run, gatePrompt, {
            ...(parsed.data.keepRules !== undefined ? { keep: parsed.data.keepRules } : {}),
            ...(keptSnapshot !== undefined ? { snapshot: keptSnapshot } : {}),
          })
          : undefined;
        return {
          code: 200,
          body: {
            status,
            ...(landing !== undefined ? { landing } : {}),
            assurance,
            ...(deliveryCheck !== undefined ? { delivery: deliveryCheck } : {}),
          },
        };
      } catch (err) {
        if (err instanceof MaintenanceDrainError) return { code: 503, body: maintenanceDrainBody(err) };
        if (err instanceof PlanLaunchUnsupportedError || err instanceof PlanGateNoteUnsupportedError) {
          return { code: 501, body: { error: message(err) } };
        }
        const changed = await gateChangedRefusal(id, err);
        if (changed !== null) return changed;
        return { code: 409, body: { error: message(err) } };
      }
    });
  }

  /**
   * (DES-STANDIN-001 §3.10, crew#1856) `{approve: true, action: 'use_stand_ins', scope}` at a stand-in hold:
   * the engine's `grantStandIns` with the open gate's opening (`gateSeq`, from the record) and the person as `actor`,
   * so a gate that closed and re-opened since is refused `gate_changed`. `always` also saves `standInReview:
   * 'always'` (after the grant took: a refused grant changes nothing). Runs inside {@link decideExclusively}.
   *
   * (crew#1998) Whether the open gate takes stand-ins is the engine's to say, and only the engine's: a hold is an
   * `escalation` gate whose denial source is `stand_in_needed`, and the gate row carries no denial source, so crew
   * cannot judge it from the record. The engine refuses `use_stand_ins` at any other gate (wicked-core
   * `stand_in_gate::refuse_use_stand_ins`), and that refusal is the answer.
   */
  async function useStandInsAtGate(
    id: string,
    decided: { ord: number | undefined; gateSeq?: number },
    scope: 'job' | 'always',
    actor: import('../core/types.js').Actor,
    input: 'voice' | undefined,
    extraDetail: Record<string, unknown>,
  ): Promise<{ code: number; body: unknown }> {
    if (decided.gateSeq === undefined) {
      return { code: 409, body: { code: 'gate_unknown', error: 'Gate unknown: the engine\'s record does not say which opening of this gate is open, so stand-ins cannot be granted for it — refresh and decide again.' } };
    }
    if (typeof adapter.grantStandIns !== 'function' || typeof adapter.supportsStandIns !== 'function' || !adapter.supportsStandIns()) {
      return { code: 501, body: { error: 'Using stand-ins at a gate needs a wicked-core-ts with Core.grantStandIns; upgrade the engine' } };
    }
    const who = `${actor.id} (${actor.kind})`;
    let status: string;
    try {
      status = await adapter.grantStandIns(id, scope, decided.gateSeq, who, decided.ord);
    } catch (err) {
      if (err instanceof MaintenanceDrainError) return { code: 503, body: maintenanceDrainBody(err) };
      const changed = await gateChangedRefusal(id, err);
      if (changed !== null) return changed;
      return { code: 409, body: { error: message(err) } };
    }
    let setting: 'saved' | 'failed' | undefined;
    if (scope === 'always') {
      try {
        // The person who answered every job is the setting's author (wicked-core#1930 F6).
        await adapter.updateSettings({ standInReview: 'always', standInConsent: settingConsent(who) });
        audit.record('settings.updated', actor, { detail: { changed: ['standInReview'], via: 'gate', runId: id } });
        setting = 'saved';
      } catch (err) {
        // The grant took (this run goes on with stand-ins); only the standing choice failed to save, and the answer says so.
        setting = 'failed';
        audit.record('settings.update_failed', actor, { detail: { key: 'standInReview', via: 'gate', runId: id, error: message(err) } });
      }
    }
    audit.record('gate.decided', actor, {
      runId: id,
      detail: {
        approve: true,
        choice: USE_STAND_INS_ACTION,
        action: USE_STAND_INS_ACTION,
        scope,
        gateSeq: decided.gateSeq,
        ...(decided.ord !== undefined ? { ord: decided.ord } : {}),
        ...(input !== undefined ? { input } : {}),
        ...extraDetail,
        status,
      },
    });
    return { code: 200, body: { status, ...(setting !== undefined ? { standInReview: setting } : {}) } };
  }

  /** (DES-CATALOG-002 §4.6) The plan a gate holds now, for a `gate_changed` answer: its ord and revision, best-effort. */
  async function currentPlanOf(runId: string, readGate = true): Promise<{ openOrd?: number; openGateSeq?: number; planRev?: number }> {
    try {
      // The caller that already read the open gate (and names its ord) asks for the plan revision only.
      const recorded = readGate ? await recordedOpenGate(runId) : null;
      const rev = openPlanGateRev(await busRows(adapter.busDbPath, runId));
      // (crew#1698) …and the opening open now, as the daemon's own gate_changed says it.
      const openSeq = recorded?.state === 'open' ? gateSeqOf(recorded.row['gate_seq']) : undefined;
      return {
        ...(recorded?.state === 'open' ? { openOrd: recorded.ord } : {}),
        ...(openSeq !== undefined ? { openGateSeq: openSeq } : {}),
        ...(rev !== undefined ? { planRev: rev } : {}),
      };
    } catch {
      return {};
    }
  }

  /** Whether the linked engine checks `expectOrd` / `expectPlanRev` (`Core.supportsPlanSendBack`). */
  function adapterSupportsPlanSendBack(): boolean {
    return typeof adapter.supportsPlanSendBack === 'function' && adapter.supportsPlanSendBack();
  }

  /** What a confirm expects the open gate to be: its ord and (crew#1698, core#1808) the opening the record showed, which
   *  the engine compares inside its serialized decision, so a gate that re-opened after this read still loses. */
  function expectFor(decidedOrd: number | undefined, gateSeq?: number): { ord: number; gateSeq?: number } | undefined {
    return decidedOrd !== undefined && adapterSupportsPlanSendBack()
      ? { ord: decidedOrd, ...(gateSeq !== undefined ? { gateSeq } : {}) }
      : undefined;
  }

  async function gateChangedRefusal(id: string, err: unknown): Promise<{ code: number; body: unknown } | null> {
    if (!/^gate_changed\b/u.test(message(err))) return null;
    return { code: 409, body: {
      code: 'gate_changed',
      error: `Gate changed: ${message(err).replace(/^gate_changed:?\s*/u, '')} — read the gate again and answer it.`,
      ...(await currentPlanOf(id)),
    } };
  }

  // The steering gate (§11.1). approve+amend = approve-with-steer; approve:false = reject (cancels).
  app.post(
    `${V}/runs/:id/gate`,
    {
      config: {
        manifest: {
          requestType: 'GateDecision',
          responseType: 'GateDecisionResult',
          // 409 twice over: a run not awaiting a human gate, and an engine refusal at confirm.
          // 501: an edited plan on an addon without the plan approval gate (DES-TEAMING-002 T3).
          // 403: an answer that is a person's (a skip, stand-ins, approving drafted rules, a command, an install) from another actor.
          statusCodes: [200, 400, 403, 404, 409, 501, 503],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const out = await decideGate(id, req.body, actorOf(req), clientDetail(req));
      return reply.code(out.code).send(out.body);
    },
  );

  /**
   * (DES-CATALOG-002 §2.5, api-types 0.192.0) Start a run held at its FIRST work-plan approval again as another card or
   * option: the crew-made reshape proposal, validated, the held gate answered Reject (`reshaped`) and the replacement
   * launched from the held run's envelope, all under the chat's lock (`ChatProposals.reshape`).
   */
  const ReshapeSchema = z.strictObject({
    card: z.string().trim().min(1).max(120),
    option: z.string().trim().min(1).max(80).nullable().optional(),
    depth: z.enum(['quick', 'standard', 'deep']).nullable().optional(),
    inputs: RevisionEditsSchema.shape.inputs,
    requestId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/),
    /** The person's press on the reshape question: the loss ids it was shown. */
    confirmLoss: z.array(z.string().min(1).max(40)).min(1).max(12).optional(),
    /** (api-types 0.194.0) The plan version a `plan_offer` was made on: both or neither. */
    ord: z.number().int().min(0).optional(),
    planRev: z.number().int().min(0).optional(),
  }).refine((b) => (b.ord === undefined) === (b.planRev === undefined), { message: 'send `ord` and `planRev` together (the plan version the offer was made on)' });
  app.post(
    `${V}/runs/:id/reshape`,
    { config: { manifest: { requestType: 'ReshapeRunBody', responseType: 'ReshapeRunResponse', statusCodes: [200, 400, 403, 404, 409, 502, 503] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!chatJobProposalsOn) return reply.code(404).send({ error: 'this daemon does not start runs again from a chat' });
      const parsed = ReshapeSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      const envelope = runTimingIndex.envelopeOf(id);
      const fromProposal = runTimingIndex.fromProposalOf(id);
      const chatId = envelope?.chatId ?? runTimingIndex.chatIdFor(id);
      if (envelope === undefined || fromProposal === undefined || chatId === undefined) {
        return reply.code(409).send({ code: 'reshape_not_chat', error: `run ${id} was not started from a chat proposal: start the other job in a chat instead` });
      }
      const gate = personChatGate(req, chatId, 'starts a run again');
      if ('refusal' in gate) return reply.code(gate.refusal.code).send(gate.refusal.body);
      const run = await adapter.runView(id);
      if (run === undefined) return reply.code(404).send({ error: 'Run not found' });
      const pid = `${chatId}:reshape:${id}:${parsed.data.requestId}`;
      // Eligible only while the run waits at its first WORK-plan approval (a PA's scope-only rev 1 may be accepted); a
      // retry after THIS reshape's own Reject (recorded on its proposal) goes on to its launch (codex r2).
      if (chatProposals.proposalOfPid(chatId, pid)?.heldRejected !== true) {
        const elig = await reshapeEligibility(id);
        if ('refusal' in elig) return reply.code(elig.refusal.code).send(elig.refusal.body);
        if (parsed.data.planRev !== undefined && (parsed.data.planRev !== elig.planRev || parsed.data.ord !== elig.ord)) {
          return reply.code(409).send({ code: 'gate_changed', error: `run ${id}'s plan changed since this was offered (now version ${elig.planRev}); look at it again`, openOrd: elig.ord, planRev: elig.planRev });
        }
      }
      const old = chatProposals.proposalOfPid(chatId, fromProposal);
      const base = old !== null && old.shape !== undefined ? factsOf(old) : null;
      const facts: JobFacts = {
        card: parsed.data.card,
        title: base?.title ?? null,
        option: parsed.data.option ?? undefined,
        depth: parsed.data.depth ?? null,
        words: base?.words ?? envelope.words,
        details: base?.details ?? [],
        repoRef: base?.repoRef ?? envelope.repoRef ?? null,
        projectId: base?.projectId ?? envelope.projectId ?? null,
        lead: base?.lead ?? envelope.primary ?? null,
        seats: base?.seats ?? null,
        inputs: { ...(base?.inputs ?? {}), ...((parsed.data.inputs ?? {}) as Record<string, import('../core/types.js').ProposalInputValue>) },
        // A QE skip given for the held run is not carried: the new shape's checks are its own.
        skipQe: null,
        by: 'person',
        source: 'reshape',
      };
      const out = await chatProposals.reshape(
        chatId,
        {
          pid,
          oldRunId: id,
          parentPid: fromProposal,
          facts,
          edits: {
            card: parsed.data.card,
            ...(parsed.data.option !== undefined ? { option: parsed.data.option } : {}),
            ...(parsed.data.depth !== undefined ? { depth: parsed.data.depth } : {}),
            ...(parsed.data.inputs !== undefined ? { inputs: parsed.data.inputs as Record<string, import('../core/types.js').ProposalInputValue> } : {}),
          },
          reducedAssurance: envelope.reducedAssurance === true,
          relaunch: {
            deliver: envelope.deliver,
            ...(envelope.deliverGate !== undefined ? { deliverGate: envelope.deliverGate } : {}),
            ...(envelope.campaignId !== undefined ? { campaignId: envelope.campaignId } : {}),
            ...(envelope.groupLabel !== undefined ? { groupLabel: envelope.groupLabel } : {}),
            ...(envelope.revisesPr !== undefined ? { revisesPr: envelope.revisesPr } : {}),
            ...(envelope.forceQeAcceptance === true ? { forceQeAcceptance: true as const } : {}),
            ...(envelope.clisJson !== undefined ? { clisJson: envelope.clisJson } : {}),
          },
          request: { id: parsed.data.requestId, digest: requestDigest({ card: parsed.data.card, option: parsed.data.option ?? null, depth: parsed.data.depth ?? null, inputs: parsed.data.inputs ?? null }) },
          confirmLoss: parsed.data.confirmLoss ?? [],
          ...(parsed.data.ord !== undefined && parsed.data.planRev !== undefined ? { heldPlan: { ord: parsed.data.ord, planRev: parsed.data.planRev } } : {}),
        },
        gate.actor,
        gate.instance,
      );
      return reply.code(out.code).send(out.body);
    },
  );

  // Cancel a running or paused run (distinct third action, §11.1).
  // (api-types 0.161.0, DES-VOICE) An optional body: the person's `reason` (said or typed) and `input: "voice"`, both
  // kept on the `run.cancelled` audit line. A bodiless cancel is unchanged; voice is a person's only (403).
  app.post(`${V}/runs/:id/cancel`, async (req, reply) => {
    const { id } = req.params as { id: string };
    // A bodiless cancel arrives as undefined, null or '' (an empty text/plain body): all three are no body.
    const parsed = CancelSchema.safeParse(req.body === undefined || req.body === null || req.body === '' ? {} : req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const reason = parsed.data.reason !== undefined && parsed.data.reason !== '' ? parsed.data.reason : null;
    const spoken = parsed.data.input === 'voice';
    if (spoken && !isHumanOperator(actorOf(req))) return reply.code(403).send({ error: 'Only a person speaks: input "voice" is a person\'s stop' });
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    try {
      const status = await adapter.cancelRun(id);
      audit.record('run.cancelled', actorOf(req), { runId: id, detail: { status, ...(reason !== null ? { reason } : {}), ...(spoken ? { input: 'voice' } : {}) } });
      return reply.send({ status });
    } catch (err) {
      return reply.code(409).send({ error: message(err) });
    }
  });

  // Advance semantics (§11.8): a gated run advances via confirmGate; otherwise
  // resumeRun re-enters the cursor. Never resumeRun a gated run (it would re-pause).
  app.post(`${V}/runs/:id/resume`, { config: { manifest: { requestType: 'ResumeRequest', statusCodes: [200, 400, 403, 404, 409, 503] } } }, async (req, reply) => {
    const parsed = ResumeSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const { id } = req.params as { id: string };
    // A gated resume confirms the gate: one decision at a time per run (crew#1083 round 5).
    return decideExclusively(id, async () => {
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    // crew#418 A: a run stranded by a deliver-phase lift collision reads `failed` from the engine
    // but its work is complete and liftable — normalize to `completed` so the terminal branch
    // below refuses resume with the DELIVER recovery (POST /runs/:id/deliver), not a re-entry.
    const conflictStrand = normalizeStranded(run);
    // DES-CHAT-ARTIFACTS-001 §6.2 (A3): a chat proposal's FAILED attempt is never resumed from its cursor: its seam flight
    // is gone (a resume would finish without landing anything) and its retry may already run. Try again is the path.
    // A still-live bound run's own gate is approved as any run's.
    if (run.session.status === 'failed' && runtime.docBindings?.isBound(id) === true) {
      return reply.code(409).send({
        error: `run ${id} answered a chat proposal: it cannot be resumed. Use Try again on its card in the chat (a new attempt at the same document).`,
        recovery: 'retry',
      });
    }
    // A TERMINAL run is refused LOUDLY, with the actual recovery named (crew#311 defect 2).
    // The engine's `resume_run` no-ops on completed/cancelled and answers the status token, so
    // this route used to reply 200 {"status":"cancelled"} — on the exact runs an operator was
    // trying to rescue, the recovery affordance read as "resume destroyed my run". A cancelled
    // run has NO in-run recovery (the path is a retry launch, `POST /runs {retryOf}`); a
    // completed run has nothing to resume — but a stranded one's work IS liftable post-hoc.
    // The 409 body carries the machine-readable pointer (`ResumeRefusal` in api-types).
    const terminal = run.session.status;
    if (terminal === 'completed' || terminal === 'cancelled') {
      const state = resolveDelivery(run, conflictStrand);
      const recovery = terminal === 'completed' && state.delivery === 'stranded'
        ? ('deliver' as const)
        : ('retry' as const);
      const why =
        terminal === 'cancelled'
          ? `run ${id} is cancelled — a terminal run cannot be resumed; relaunch the work as a new run with POST /runs {"retryOf":"${id}"}`
          : state.delivery === 'stranded'
            ? `run ${id} is already completed — nothing to resume; its unlifted work is on the wicked/${id} branch: deliver it with POST /runs/${id}/deliver`
            : state.delivery === 'pushed'
              ? `run ${id} is already completed and delivered — its branch ${state.deliverBranch ?? `wicked/${id}`} is on ${state.deliverRemote ?? 'origin'} (no pull request: that origin is not a GitHub host gh can resolve); nothing to resume`
            : state.delivery === 'vacuous'
              ? `run ${id} is already completed, but VACUOUSLY — its units produced no work to resume or deliver; relaunch with POST /runs {"retryOf":"${id}"}`
              : `run ${id} is already completed — nothing to resume; relaunch the work as a new run with POST /runs {"retryOf":"${id}"}`;
      return reply.code(409).send({ error: why, recovery });
    }
    try {
      const gated = run.session.status === 'awaiting_human';
      // (crew#1698, codex r1 on b7-standin) A resume naming a gate OPENING answers that gate: once it has closed,
      // nothing is resumed on its word.
      if (!gated && parsed.data.gateSeq !== undefined) {
        return reply.code(409).send({
          code: 'gate_changed',
          error: `Gate changed: this decision was made on opening ${parsed.data.gateSeq} of a gate, but run ${id} is ${run.session.status}, not parked at a gate — it was answered. Nothing was resumed.`,
        });
      }
      // A gated resume IS a gate approval, so it lands a steering-author proposal exactly like
      // POST /runs/:id/gate would — the "no side door" rule (task #88) holds for the landing
      // write too (crew#388). Prompt captured pre-confirm; see the gate route.
      // A gated resume IS an approve, so it is judged by the record like every decision, passes the
      // same delivery checks (freeze, EX-03) — no side door around the deliver gate — and answers
      // with the gated unit's receipt.
      const decided = gated ? await gateForDecision(run, parsed.data.ord, actorOf(req), parsed.data.gateSeq !== undefined ? { gateSeq: parsed.data.gateSeq } : {}) : undefined;
      if (decided !== undefined && 'refusal' in decided) return reply.code(decided.refusal.code).send(decided.refusal.body);
      const draftRefused = gated && approveLandsRules(run) ? proposalApproveRefused(actorOf(req)) : null;
      if (draftRefused !== null) return reply.code(403).send(draftRefused);
      const steeringPropose =
        gated && isSteeringAuthorRun(run);
      const gatePrompt = steeringPropose ? decided?.prompt : undefined;
      const gatedUnit = decided?.gated;
      let deliveryCheck: { qeAcceptance: QeAcceptanceCheck | null } | undefined;
      if (gatedUnit !== undefined && isDeliverUnit(gatedUnit)) {
        const refused = await deliverApprovalRefusal(run, gatedUnit);
        if ('refusal' in refused) return reply.code(refused.refusal.code).send(refused.refusal.body);
        deliveryCheck = { qeAcceptance: refused.qeAcceptance };
      }
      if (gated) {
        const who = actorOf(req);
        adapter.recordGateActor?.(id, `${who.id} (${who.kind})`);
      }
      const status = gated ? await adapter.confirmGate(id, true, undefined, undefined, undefined, undefined, expectFor(decided?.ord, decided !== undefined && !('refusal' in decided) ? decided.gateSeq : undefined)) : await adapter.resumeRun(id);
      // A resume of a gated run IS a gate approval — audit it as one, so the
      // "who approved" trail has no side door (task #88).
      audit.record(gated ? 'gate.decided' : 'run.resumed', actorOf(req), {
        runId: id,
        detail: gated ? { approve: true, via: 'resume', ...clientDetail(req), status } : { status },
      });
      const landing = steeringPropose
        ? await landSteeringProposal({ adapter, audit, actor: actorOf(req) }, run, gatePrompt)
        : undefined;
      return reply.send({
        status,
        ...(landing !== undefined ? { landing } : {}),
        ...(gated ? { assurance: receiptOf(gatedUnit) } : {}),
        ...(deliveryCheck !== undefined ? { delivery: deliveryCheck } : {}),
      });
    } catch (err) {
      if (err instanceof MaintenanceDrainError) return reply.code(503).send(maintenanceDrainBody(err));
      const changed = await gateChangedRefusal(id, err);
      return reply.code(changed?.code ?? 409).send(changed?.body ?? { error: message(err) });
    }
    });
  });

  // Inject an operator message into a run's active worker(s) (§11.7).
  // target="all" broadcasts; any other value targets a specific CLI key.
  // Use sessions() (IDs only) for existence check — cheaper than sessionsDetail() on a hot path.
  app.post(`${V}/runs/:id/inject`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = InjectSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    const spoken = parsed.data.input === 'voice';
    if (spoken && !isHumanOperator(actorOf(req))) return reply.code(403).send({ error: 'Only a person speaks: input "voice" is a person\'s note' });
    const ids = await adapter.sessions();
    if (!ids.includes(id)) return reply.code(404).send({ error: 'Run not found' });
    try {
      // Remembered BEFORE the engine call (its queued frame can reach /ws before the call returns), and forgotten if
      // the engine refuses it: a send that never happened labels nothing and evicts nothing.
      const token = spoken ? voiceInputs.remember(id, parsed.data.message, parsed.data.target) : null;
      try {
        await adapter.injectWorkerMessage(id, parsed.data.message, parsed.data.target);
      } catch (err) {
        if (token !== null) voiceInputs.forget(id, token);
        throw err;
      }
      if (token !== null) voiceInputs.settle(id);
      // (crew#1392) The words too, capped: the run's context document shows a person's steer under Decisions.
      audit.record('run.injected', actorOf(req), {
        runId: id,
        detail: { target: parsed.data.target, words: injectWords(parsed.data.message), ...(spoken ? { input: 'voice' } : {}) },
      });
      // DC-S4a host: the operator's mid-run steering text (review S9).
      if (decisions !== null) {
        decisions.track(ingestDecision(decisions, {
          host: 'inject',
          actor: actorOf(req),
          words: parsed.data.message,
          projectId: projects.index.projectOf(id) ?? null,
          runId: id,
        }));
      }
      return reply.send({ status: 'ok' });
    } catch (err) {
      return reply.code(409).send({ error: message(err) });
    }
  });

  /** Whether `workflow` names a preset the engine resolves first (built-in or the project's). An engine
   *  without presets, or a read that fails, answers `false`: the launch then keeps its gates. Hoisted. */
  async function namesPreset(workflow: string, projectId: string | undefined): Promise<boolean> {
    if (typeof adapter.listPresets !== 'function') return false;
    try {
      return (await adapter.listPresets(projectId)).some((p) => p.name === workflow);
    } catch {
      return false;
    }
  }

  /** (J6 K1) Whether `workflow` names a preset whose every step runs as a host tool (`executor.type: "tool"`), so it
   *  has no agent session to lead in power mode. A read that fails answers `false`. Hoisted. */
  async function presetIsToolOnly(workflow: string, projectId: string | undefined): Promise<boolean> {
    if (typeof adapter.listPresets !== 'function') return false;
    try {
      const presets = (await adapter.listPresets(projectId)).filter((preset) => preset.name === workflow);
      const preset = presets.find((candidate) => candidate.scope !== 'global') ?? presets[0];
      return preset !== undefined && isToolOnly(preset);
    } catch {
      return false;
    }
  }

  function isToolOnly(preset: Preset): boolean {
    const steps = preset.steps ?? [];
    return steps.length > 0 && steps.every((step) => {
      const executor = step['executor'];
      return typeof executor === 'object' && executor !== null && (executor as { type?: unknown }).type === 'tool';
    });
  }

  /** The linked engine runs power mode (an adapter double without the method does not). Hoisted. */
  function powerSupported(): boolean {
    return typeof adapter.supportsPowerMode === 'function' && adapter.supportsPowerMode();
  }

  /** A hand launch of the run review is prepared by the daemon (DES-RUNS-REVIEW-001 §3) when it carries the review service. */
  function reviewPrepared(workflow: string): boolean {
    return workflow === REVIEW_WORKFLOW && runtime.reviewLaunch !== undefined;
  }

  /** (studio#1150) What `launchPosture` reads of this daemon, for `POST /runs` and `POST /runs/preview` alike. */
  const postureFacts: PostureFacts = {
    powerModeDefault: async () => (await adapter.getSettings()).powerModeDefault ?? true,
    namesPreset,
    powerSupported,
    toolOnly: presetIsToolOnly,
      // The delivery contract (crew#393): a completed code run must end with a reviewable
      // deliverable, or an explicit, recorded decision not to. So the deliver option is resolved
      // HERE, at the boundary, for every launch:
      //   - explicit 'pr' / 'none' wins (the operator decided);
      //   - omitted + repo-scoped + a CODE-WORK workflow (the def carries at least one
      //     `executes_code` phase that is NOT an evaluator — feature/bug/migration and a Tool
      //     phase that writes, not chat/onboarding/recon, and not domain-extraction, whose only
      //     code phase is the `coverage` EVALUATOR, which executes code solely to write its own
      //     report into the tree for its validator — nothing to deliver) ⇒ the
      //     daemon's `deliverDefault` setting ('pr' unless the operator flipped it). A verified
      //     repository with no origin stays local, so an automatic PR phase cannot strand its work. The default
      //     for repositories with an origin is the one
      //     that keeps run 83052f0b's work from stranding invisibly again. The code-work guard is
      //     the issue's own scope ("default deliver:'pr' for CODE-WORK launches"): a read-only
      //     workflow leaves a clean worktree, and the deliver script FAILS a clean worktree loudly
      //     ("nothing to deliver", crew#317) — defaulting it on would flip every repo-scoped chat
      //     from completed to failed;
      //   - omitted otherwise ⇒ 'none': a repo-less run has no worktree to lift, and a free-text
      //     run has no def to append the deliver phase to (the adapter REFUSES deliver:'pr'
      //     without a workflow rather than silently dropping it, so defaulting it on would turn
      //     a legal launch into a 400).
      // The adapter input spells 'none' as an omitted field; the audit entry below records the
      // RESOLVED value either way, plus whether it was defaulted.
    deliverDefault: async (workflow, repoRef) => {
      // Unknown def ⇒ no default (the launch fails at workflow resolution with its own error —
      // defaulting 'pr' onto it would swap that for a misleading deliver-flavored one).
      const def = adapter.getWorkflow(workflow);
      if (def === null || !def.phases.some((p) => p.executes_code === true && p.role !== 'evaluator')) return 'none';
      if ((await adapter.getSettings()).deliverDefault === 'none') return 'none';
      const root = await repoRootOf(repoRef);
      if (root !== undefined && await readDeliverOriginUrl(root) === '') return 'none';
      return 'pr';
    },
    // crew#1418 / crew#1585: prepared reviews, evals and maps never deliver.
    preparationDropsDelivery: (workflow) => workflow === REVIEW_CHANGE_WORKFLOW || reviewPrepared(workflow) ||
      workflow === RUN_EVALS_WORKFLOW || workflow === DOMAIN_MAPPING,
  };

  // ── Power mode (program DES-POWER-MODE; api-types 0.149.0) ─────────────────────────────────────
  // The engine computes every rigor value; these routes only carry a person's switch, raise or pause
  // answer to it (human actors only: a worker or plugin bearer gets 403) and read its record back.
  const RIGORS = ['light', 'standard', 'high', 'highest'] as const;
  interface RunBusRowOut { eventId: number; seq: number; type: string; runId: string; at: number; payload: Record<string, unknown> }
  /** A trimmed free-text field: empty is absent (`null`), never `""`. */
  const textOrNull = (v: string | null | undefined): string | null => (v === undefined || v === null || v.trim() === '' ? null : v.trim());
  const PowerToggleSchema = z.strictObject({ on: z.boolean(), reason: z.string().trim().max(2000).nullish() });
  const RigorRaiseSchema = z.strictObject({ atLeast: z.enum(RIGORS), reason: z.string().trim().min(1).max(2000) });
  const PowerPauseSchema = z.strictObject({
    decision: z.enum(['continue_high', 'continue', 'switch_phased', 'stop']),
    note: z.string().trim().max(8000).nullish(),
    // (crew#1739) The pause the person answered, as the card showed it (`PowerPause.checkpoint` / `.at`).
    checkpoint: z.number().int().positive().optional(),
    at: z.number().int().nonnegative().optional(),
  });
  /** (crew#1739) Each run's pause answers, one at a time (`onePauseAnswer`). */
  const pauseAnswers = new Map<string, Promise<unknown>>();
  const onePauseAnswer = <T>(runId: string, op: () => Promise<T>): Promise<T> => {
    const next = (pauseAnswers.get(runId) ?? Promise.resolve()).then(op, op);
    const settled = next.then(() => undefined, () => undefined);
    pauseAnswers.set(runId, settled);
    void settled.then(() => { if (pauseAnswers.get(runId) === settled) pauseAnswers.delete(runId); });
    return next;
  };
  /** A power pause's identity: its checkpoint and when it opened (`PowerPause`), or null when none is open. */
  const pauseIdentity = (view: Record<string, unknown> | null): { checkpoint: number; at: number } | null => {
    const pause = view?.['pause'] as { checkpoint?: unknown; at?: unknown } | null | undefined;
    return pause && typeof pause.checkpoint === 'number' && typeof pause.at === 'number' ? { checkpoint: pause.checkpoint, at: pause.at } : null;
  };
  /** An engine refusal as HTTP: `not_found:` 404, `conflict:` 409, `refused:` / `bad_request:` 409 / 400. */
  const powerError = (reply: FastifyReply, err: unknown) => {
    const msg = message(err);
    const reason = msg.replace(/^(?:Error: )?(?:not_found|conflict|refused|bad_request): /, '');
    if (/\bnot_found:/.test(msg)) return reply.code(404).send({ error: 'Run not found', reason });
    if (/\bbad_request:/.test(msg)) return reply.code(400).send({ error: 'Invalid request', reason });
    return reply.code(409).send({ error: 'Refused', reason });
  };
  const powerView = async (id: string): Promise<{ runId: string } & Record<string, unknown> | null> => {
    const view = await adapter.runView(id);
    if (view === undefined) return null;
    const power = (view.session as { power?: Record<string, unknown> | null }).power ?? null;
    if (power === null) {
      return {
        runId: id, on: false, available: false, refusedReason: 'this run was launched phased', rigor: null, plan: null,
        history: [], toggles: [], orchestrator: { cli: null, ord: null, turns: 0, inTurn: false, sessionRestarts: 0 },
        turnLog: [], checkpoints: 0, handoff: null, pause: null, outcome: null, floors: [],
      };
    }
    return { runId: id, ...power };
  };

  app.get(`${V}/runs/:id/power`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const view = await powerView(id);
    if (view === null) return reply.code(404).send({ error: 'Run not found' });
    return reply.send(view);
  });

  app.post(`${V}/runs/:id/power`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = PowerToggleSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const actor = actorOf(req);
    if (!isHumanOperator(actor)) return reply.code(403).send({ error: 'Only a person can flip power mode' });
    if (!powerSupported()) return reply.code(501).send({ error: 'This engine has no power mode' });
    try {
      const reason = textOrNull(parsed.data.reason);
      const st = await adapter.setPowerMode(id, parsed.data.on, actor.id, reason);
      audit.record('run.power_mode.toggled', actor, { runId: id, detail: { on: parsed.data.on, reason } });
      return reply.send({ runId: id, ...st });
    } catch (err) {
      return powerError(reply, err);
    }
  });

  app.post(`${V}/runs/:id/rigor`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = RigorRaiseSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const actor = actorOf(req);
    if (!isHumanOperator(actor)) return reply.code(403).send({ error: 'Only a person can raise rigor' });
    if (!powerSupported()) return reply.code(501).send({ error: 'This engine has no power mode' });
    try {
      const st = await adapter.raiseRigor(id, parsed.data.atLeast, actor.id, parsed.data.reason);
      audit.record('run.rigor.raised', actor, { runId: id, detail: { atLeast: parsed.data.atLeast, reason: parsed.data.reason } });
      return reply.send({ runId: id, ...st });
    } catch (err) {
      return powerError(reply, err);
    }
  });

  app.post(`${V}/runs/:id/power/pause`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = PowerPauseSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    const actor = actorOf(req);
    if (!isHumanOperator(actor)) return reply.code(403).send({ error: 'Only a person can answer a power-mode pause' });
    if (!powerSupported()) return reply.code(501).send({ error: 'This engine has no power mode' });
    // (crew#1739) One answer per run at a time: the read of the open pause and the engine's answer are one step, so a
    // second answer reads what the first left (a newer pause, or none) and is refused if it named the old one. Every
    // pause answer goes through this route.
    return onePauseAnswer(id, async () => {
      try {
        // (crew#1739) Which pause this answer is for. One that names a pause no longer open is refused, so a queued
        // answer (studio's undo window) never lands on a newer pause the person never saw.
        const view = await powerView(id);
        const open = pauseIdentity(view);
        const { checkpoint, at } = parsed.data;
        if (view !== null && (checkpoint !== undefined || at !== undefined) &&
            (open === null || (checkpoint !== undefined && checkpoint !== open.checkpoint) || (at !== undefined && at !== open.at))) {
          return reply.code(409).send({
            error: 'Pause changed',
            reason: open === null
              ? 'This pause was already answered, and the run is not paused now. Nothing was changed.'
              : `This answer was for an earlier pause; the run is now paused at checkpoint ${open.checkpoint}. Read the pause again. Nothing was changed.`,
            open,
          });
        }
        const note = textOrNull(parsed.data.note);
        const st = await adapter.answerPowerPause(id, parsed.data.decision, note, actor.id);
        audit.record('run.power_mode.paused', actor, { runId: id, detail: { decision: parsed.data.decision } });
        if (decisions !== null && note !== null) {
          decisions.track(ingestDecision(decisions, {
            host: 'inject', actor, words: note, projectId: projects.index.projectOf(id) ?? null, runId: id,
          }));
        }
        return reply.send({ runId: id, ...st, answered: open });
      } catch (err) {
        if (err instanceof MaintenanceDrainError) return reply.code(503).send(maintenanceDrainBody(err));
        return powerError(reply, err);
      }
    });
  });

  /** The run's `wicked.run.*` bus mirror after a cursor (`RunBusPage`). Read through the engine's own bus
   *  read and filtered to this run; a page scans at most 1000 bus rows past the cursor. */
  app.get(`${V}/runs/:id/bus`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { after?: string; limit?: string };
    const after = Math.max(0, Number.parseInt(q.after ?? '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '200', 10) || 200));
    const first = adapter.readBus(after, 1000, 'wicked.run.');
    if (first === null) return reply.code(503).send({ error: 'This daemon has no bus' });
    const rows: RunBusRowOut[] = [];
    // Scan until `limit` rows of THIS run, or the bus tail (bounded: at most 20 batches per request).
    // The cursor is the last row returned, or `after` when none matched: an empty page means "nothing
    // yet", never "skipped" (a later read resumes exactly where this one stopped).
    let scan = after;
    for (let batch = 0; batch < 20 && rows.length < limit; batch++) {
      let page: { next?: number; rows?: Array<Record<string, unknown>> };
      try {
        page = JSON.parse(await (batch === 0 ? first : adapter.readBus(scan, 1000, 'wicked.run.')!)) as typeof page;
      } catch (err) {
        if (rows.length > 0) break;
        return reply.code(503).send({ error: `The bus could not be read: ${message(err)}` });
      }
      const events = page.rows ?? [];
      if (events.length === 0) break;
      for (const e of events) {
        const eventId = Number(e['event_id'] ?? 0);
        scan = Math.max(scan, eventId);
        // The engine's read decodes payloads; a non-object payload (another producer's row) is skipped.
        const payload = e['payload'];
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue;
        const pl = payload as Record<string, unknown>;
        if (pl['runId'] !== id) continue;
        rows.push({ eventId, seq: Number(pl['seq'] ?? 0), type: String(e['event_type'] ?? ''), runId: id, at: Number(pl['at'] ?? 0), payload: pl });
        if (rows.length >= limit) break;
      }
      if (typeof page.next === 'number' && page.next <= scan && events.length < 1000) break;
    }
    const cursor = rows.length > 0 ? rows[rows.length - 1]!.eventId : after;
    return reply.send({ rows, cursor });
  });

  /**
   * crew#1058 / #1083 round 7: the runs with a reassign in flight. A second reassign of the same run
   * is refused before it queues on the decision lock — queued, it would act on the state the first
   * left (re-seat a worker the first just started, or approve twice).
   */
  const reassignsInFlight = new Set<string>();
  /**
   * (crew#1512, studio#1170) The engine's list of a gate's answers ({@link GateAction}) less what CREW refuses on
   * the same gate, by the same checks its POST routes run: every `approve: true` answer at a deliver unit that
   * the delivery checks refuse (the freeze; QE acceptance with no attributed PASS) — the in-place `skip_qe` kept
   * when the checks take it — every one on an analysis run's held plan change (crew#1157), and a reassign on a
   * steering-author run (its approve lands the proposal). Marks
   * `humanOnly` where crew answers a non-human actor 403 (`human_operator_only`, or `proposal_approve_human_only`
   * where the approve lands drafted rules).
   */
  async function crewGateActions(
    run: SessionView,
    gated: WorkUnit | undefined,
    gateKind: string,
    actions: GateAction[],
    /** (crew#1950) The run's QE check, read once per GET and shared with the `skipQe` offer. */
    qeCheck: (run: SessionView) => Promise<QeAcceptanceCheck | null> = qeAcceptanceCheckFor,
  ): Promise<GateAction[]> {
    const declines = (a: GateAction): boolean => a.action === 'reject' || a.action === 'request_changes';
    // crew#1157 / crew#1259: an analysis or delivering chat run's held plan change is never approved (`gateForDecision`): only the declines stay.
    let approveRefused = chatPlanRefusal(run.session.id, { gateKind }) !== null;
    let skipRefused = approveRefused;
    if (!approveRefused && gated !== undefined && isDeliverUnit(gated)) {
      approveRefused = 'refusal' in (await deliverApprovalRefusal(run, gated, undefined, qeCheck));
      skipRefused = 'refusal' in (await deliverApprovalRefusal(run, gated, 'skip', qeCheck));
    }
    const steering = isSteeringAuthorRun(run);
    const landsRules = approveLandsRules(run);
    return actions
      .filter((a) => declines(a) || !(a.action === SKIP_QE_ACTION ? skipRefused : approveRefused))
      .filter((a) => !(steering && a.action === 'reassign'))
      .map((a) => (a.action === SKIP_QE_ACTION || a.action === SKIP_RULES_ACTION || a.action === USE_STAND_INS_ACTION
        || (a.action === 'approve' && a.noteIntent === 'skip_rules') || (landsRules && !declines(a))
        ? { ...a, humanOnly: true as const } : a));
  }

  /**
   * codex r1 on #1060: whether approving the run's open gate ACCEPTS the parked unit's work rather
   * than re-running it (wicked-core `confirm_gate`: a `judge_unavailable` / `qe_reviewer_unavailable`
   * denial on the cursor unit is judged by the operator; an open `review_adjudication` gate lands
   * with carried items). Says what the approve does, or `null` when it re-runs the unit.
   */
  async function approveAcceptsWork(run: SessionView, ord: number, gateKind: string | undefined): Promise<string | null> {
    const unit = run.units.find((u) => u.ord === ord);
    const denial = (unit as { denial?: { source?: unknown } | null } | undefined)?.denial;
    if (unit?.status === 'rejected' && (denial?.source === 'judge_unavailable' || denial?.source === 'qe_reviewer_unavailable' || denial?.source === 'qe_inconclusive')) {
      return 'is the operator\'s judgment of the work as it stands (no judge could rule)';
    }
    if (gateKind === 'review_adjudication') {
      return 'lands the reviewed work with its carried items';
    }
    return null;
  }

  // The manual operator lever (crew#442): recycles a run's CURSOR unit via the same
  // `adapter.reassignUnit` path the stall-watchdog's automatic escalation uses, for when a
  // wedged unit needs recovering and auto-escalation is off, exhausted, or itself failed. Scoped
  // to `executing` runs only — the same scope the automatic ladder acts within, since only an
  // executing run has a cursor unit to reassign.
  app.post(
    `${V}/runs/:id/reassign`,
    { config: { manifest: { requestType: 'ReassignRequest', statusCodes: [200, 400, 403, 404, 409, 503] } } },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ReassignSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    // A blank note is absent whatever its length; the cap is on the RAW bytes of a non-blank note
    // as sent (padding counts), checked before the trim.
    const rawNote = parsed.data.note;
    const note = rawNote?.trim() || undefined;
    if (note !== undefined && Buffer.byteLength(rawNote!, 'utf8') > GUIDANCE_MAX_BYTES) {
      return reply.code(400).send({
        error: `note exceeds the ${GUIDANCE_MAX_BYTES}-byte cap — a note this size belongs in the problem statement or a linked doc`,
      });
    }
    // One reassign per run at a time, refused rather than queued (crew#1083 round 7), then the gate
    // decision lock every confirming path shares, held from this read of the run through the re-seat
    // and the confirm (crew#1083 round 5).
    if (reassignsInFlight.has(id)) {
      return reply.code(409).send({ error: `a reassign of run ${id} is already in flight. Nothing was changed.` });
    }
    reassignsInFlight.add(id);
    try {
    return await decideExclusively(id, async () => {
    const run = await adapter.runView(id);
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    // Wave 6 (F-7R2-007 root fix): a run PARKED at a gate on a dead seat — the stall watchdog's
    // escalation gate, or a verdict escalation — is reassigned and approved in ONE call. crew#1058:
    // with a named seat it is REASSIGN-THEN-APPROVE. The engine re-seats a parked run's cursor unit
    // without dispatching it (wicked-core#773, `reseat_parked_unit`, core-ts >= 0.13.0) and refuses
    // a seat it cannot honour (an author's seat for a review under a distinct-evaluator contract,
    // a ballot-only seat, a held plan) with the run untouched, so a refusal is a 409 with the gate
    // still open; the approve then dispatches the unit once, on the new seat. The old order
    // (approve, then reassign) approved first, so a refused reassign left the failed seat running
    // again. Without a named seat (the council's pick) the engine needs a running unit to re-route,
    // so that path stays approve-then-reassign. Audited as BOTH a gate decision
    // (`via: 'reassign'`) and a reassign, so the "who approved" trail has no side door.
    // A steering-author propose gate is NOT approvable this way: its approve LANDS the proposal
    // through `POST /runs/:id/gate` (crew#388), and a reassign is not a review of the rules.
    const gated = run.session.status === 'awaiting_human';
    if (run.session.status !== 'executing' && !gated) {
      return reply.code(409).send({
        error: `run ${id} is ${run.session.status}, not executing — only an executing run has a cursor unit to reassign`,
      });
    }
    if (gated && typeof adapter.confirmGate !== 'function') {
      // A partial adapter (a directly-driven route set) cannot approve the gate on the caller's
      // behalf — say so by name, never a TypeError dressed as a refusal.
      return reply.code(409).send({
        error:
          `run ${id} is awaiting_human, not executing — the engine reassigns only an executing run, and ` +
          `this build cannot approve the gate on your behalf (no confirmGate); approve via POST /runs/${id}/gate, then reassign`,
      });
    }
    if (gated && isSteeringAuthorRun(run)) {
      return reply.code(409).send({
        error: `run ${id} is awaiting a steering-author propose gate — approve or reject it via POST /runs/${id}/gate (the approve lands the proposal); reassign is not a review of the rules`,
      });
    }
    if (!gated && note !== undefined) {
      return reply.code(400).send({
        error: `run ${id} is executing, not parked at a gate — a note rides only a gated reassign (it is the approve's amendment). Nothing was reassigned.`,
      });
    }
    // (crew#1698, codex r1 on b7-standin) An answer naming a gate OPENING was made on a gate: once that gate has
    // closed (another decision released it before this one got the lock), it changes no running work.
    if (!gated && parsed.data.gateSeq !== undefined) {
      return reply.code(409).send({
        code: 'gate_changed',
        error: `Gate changed: this decision was made on opening ${parsed.data.gateSeq} of a gate, but run ${id} is ${run.session.status}, not parked at a gate — it was answered. Nothing was reassigned.`,
      });
    }
    const requestedCli = parsed.data.cli;
    if (requestedCli !== undefined) {
      const pool = Array.isArray(run.session.clis) ? run.session.clis : [];
      if (!pool.includes(requestedCli)) {
        return reply.code(400).send({
          error: `cli "${requestedCli}" is not in this run's seat pool (${pool.join(', ') || 'none known'})`,
        });
      }
    }
    // A gated reassign APPROVES the gate, so it is judged by the record like every decision and passes
    // the same delivery checks (freeze, wicked-core#850 EX-03) when the gate holds the deliver unit
    // (codex r1 on the EX-03 PR).
    const decided = gated ? await gateForDecision(run, parsed.data.ord, actorOf(req), parsed.data.gateSeq !== undefined ? { gateSeq: parsed.data.gateSeq } : {}) : undefined;
    if (decided !== undefined && 'refusal' in decided) return reply.code(decided.refusal.code).send(decided.refusal.body);
    if (decided !== undefined) {
      const gatedUnit = decided.gated;
      if (gatedUnit !== undefined && isDeliverUnit(gatedUnit)) {
        const refused = await deliverApprovalRefusal(run, gatedUnit);
        if ('refusal' in refused) return reply.code(refused.refusal.code).send(refused.refusal.body);
      }
    }
    const cursor = resolveCursorUnit(run);
    const ord = cursor?.ord ?? run.session.unit_ix;
    if (!gated && parsed.data.ord !== undefined && parsed.data.ord !== ord) {
      return reply.code(409).send({ code: 'gate_changed', error: `Run changed: this decision was made on cursor unit ${parsed.data.ord}, but the cursor is at unit ${ord}. Nothing was reassigned.` });
    }
    // (crew#1512) A parked run's reassign APPROVES its gate, so it is the engine's list that says whether this gate
    // takes one and on which seats — checked before anything is re-seated or approved. An addon without the read keeps
    // the older rule (`approveAcceptsWork`, below); with the read, a failed or stale one changes nothing.
    // The adapter always has the method; whether the ADDON carries the read is `supportsGateActions` (a partial adapter
    // that defines `gateActions` itself carries it).
    const listsActions = gated && typeof adapter.gateActions === 'function' && (adapter.supportsGateActions?.() ?? true);
    if (listsActions) {
      const listed = await adapter.gateActions!(id).catch(() => undefined);
      if (listed === undefined || listed === null || listed.ord !== ord) {
        return reply.code(409).send({ error: `run ${id}'s open gate could not be read for its answers — read the gate again. Nothing was changed.`, code: 'gate_unknown' });
      }
      const offer = listed.actions.find((a) => a.action === 'reassign');
      if (offer === undefined) {
        const approve = listed.actions.find((a) => a.action === 'approve');
        return reply.code(409).send({
          error: `run ${id}'s gate takes no reassign${approve !== undefined ? ` (its approve is ${approve.intent.replace(/_/g, ' ')})` : ''} — answer it via POST /runs/${id}/gate. Nothing was changed.`,
          code: 'action_not_offered',
        });
      }
      if (requestedCli === undefined || !(offer.seats ?? []).includes(requestedCli)) {
        return reply.code(409).send({
          error: `run ${id}'s gate re-seats unit ${ord} only on ${(offer.seats ?? []).join(', ') || 'no seat'}${requestedCli === undefined ? ': name one' : `, not '${requestedCli}'`}. Nothing was changed.`,
          code: 'seat_not_offered',
        });
      }
    }
    let noteRode = false;
    const approve = async (): Promise<void> => {
      if (typeof adapter.confirmGate !== 'function') return; // refused above for a gated run
      const who = actorOf(req);
      adapter.recordGateActor?.(id, `${who.id} (${who.kind})`);
      const status = await adapter.confirmGate(id, true, note, undefined, undefined, undefined, expectFor(decided?.ord, decided !== undefined && !('refusal' in decided) ? decided.gateSeq : undefined));
      noteRode = note !== undefined;
      audit.record('gate.decided', actorOf(req), {
        runId: id,
        detail: { approve: true, via: 'reassign', ...clientDetail(req), status },
      });
    };
    const reassigned = (approved: boolean): void => {
      audit.record('run.reassigned', actorOf(req), {
        runId: id,
        detail: { ord, ...(requestedCli !== undefined ? { cli: requestedCli } : {}), ...(gated ? { approved } : {}), ...(noteRode ? { note: true } : {}) },
      });
    };
    if (gated && requestedCli !== undefined) {
      // codex r1 on #1060: an approve that ACCEPTS the parked work instead of re-running the unit —
      // a `judge_unavailable` / `qe_reviewer_unavailable` denial (the operator judges, the unit
      // counts) or a `review_adjudication` gate (lands with carried items) — must not follow a
      // re-seat: the new seat would be recorded on work it never did, and never run.
      const accepts = listsActions ? null : await approveAcceptsWork(run, ord, decided?.gateKind);
      if (accepts !== null) {
        return reply.code(409).send({
          error: `run ${id} is parked at a gate whose approve ${accepts}, so a reassign would not run unit ${ord} on '${requestedCli}' — approve, send back or stop it via POST /runs/${id}/gate. Nothing was changed.`,
        });
      }
      // The re-seat and the approve are two engine commands; the in-flight refusal and the lock this
      // runs under keep a second reassign (or any decision) of the run from landing between them.
      try {
        await adapter.reassignUnit(id, ord, requestedCli);
      } catch (err) {
        // The engine refused the seat with the run untouched: nothing was approved.
        return reply.code(409).send({ error: `${message(err).replace(/\.$/u, '')}. Nothing was approved; the gate is still open.` });
      }
      try {
        await approve();
      } catch (err) {
        reassigned(false);
        const changed = await gateChangedRefusal(id, err);
        return reply.code(409).send({
          ...(changed?.body as object | undefined),
          error: `unit ${ord} was re-seated on ${requestedCli}, but approving the gate failed: ${message(err)} — read the run's gate before answering again`,
        });
      }
      reassigned(true);
      return reply.send({ status: 'ok', ord, cli: requestedCli, approved: true });
    }
    try {
      if (gated) await approve();
      await adapter.reassignUnit(id, ord, requestedCli ?? null);
      reassigned(true);
      return reply.send({
        status: 'ok',
        ord,
        ...(requestedCli !== undefined ? { cli: requestedCli } : {}),
        ...(gated ? { approved: true } : {}),
      });
    } catch (err) {
      const changed = await gateChangedRefusal(id, err);
      return reply.code(changed?.code ?? 409).send(changed?.body ?? { error: message(err) });
    }
    });
    } finally {
      reassignsInFlight.delete(id);
    }
  });

  // The gate prompt for a paused run, so a fresh browser can render the gate after a late join.
  //
  // Cache first, durable event log second (FINDING-051). The cache is process-lifetime, so before
  // the fallback existed a daemon restart left every parked run unable to say what it was asking —
  // not because the prompt was gone (core records `awaitingHuman` to the log) but because nothing
  // read it. A restart is routine: deploy, crash, laptop sleep.
  // (crew#1950) Each read's parts, timed: the answer's Server-Timing header, and one warn line for a slow read.
  const gateReadTimers = new WeakMap<object, GateReadTimer>();
  app.get(`${V}/runs/:id/gate`, {
    onSend: (req, reply, payload, done) => {
      // Taken off first, so a send that re-enters this hook (an error answer) times nothing twice; and nothing here
      // may replace the answer: a failed header or log line is dropped (codex r1).
      const timer = gateReadTimers.get(req);
      gateReadTimers.delete(req);
      if (timer !== undefined) {
        try {
          const total = timer.total();
          reply.header('Server-Timing', timer.header(total));
          const slow = timer.slowLine((req.params as { id: string }).id, reply.statusCode, total);
          if (slow !== null) req.log.warn(slow);
        } catch {
          // Diagnostics only.
        }
      }
      done(null, payload);
    },
  }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const timer = new GateReadTimer();
    gateReadTimers.set(req, timer);
    // F35, crew#1775: this run's view only, never every run's (studio reads this route for parked runs,
    // from every open tab): one engine read of this run, off the actor, as the store is when it starts.
    // Read once per request: the cached-but-not-servable path and the miss path share it (coord review C6).
    let viewRead: Promise<SessionView | undefined> | undefined;
    const runOf = (): Promise<SessionView | undefined> => (viewRead ??= timer.time('view', () => adapter.runView(id)));
    // (crew#1950) A deliver gate's QE acceptance check, read ONCE per request on this request's run snapshot: the
    // skipQe offer and the approve filter (crewGateActions, and its retry) share it. Never kept past the request.
    let qeRead: { run: SessionView; check: Promise<QeAcceptanceCheck | null> } | undefined;
    const qeCheckOf = (run: SessionView): Promise<QeAcceptanceCheck | null> => {
      if (qeRead?.run !== run) qeRead = { run, check: timer.time('deliver-qe', () => qeAcceptanceCheckFor(run, 'gate', timer.time)) };
      return qeRead.check;
    };
    // (rejudge, api-types 0.134.0) A gate whose unit no judge could rule on says whether its judge
    // can be re-run now, and from which seats — the engine's own selection, read each time (a seat
    // signed in since the pause counts). Absent on every other gate and on an addon without the read.
    const rejudgeAt = async (ord: number, run: SessionView | undefined): Promise<{ rejudge?: RejudgeOffer }> => {
      const gated = run?.units?.find((u) => u.ord === ord);
      const denial = (gated as { denial?: { source?: unknown } | null } | undefined)?.denial;
      if (gated?.status !== 'rejected' || denial?.source !== 'judge_unavailable') return {};
      if (typeof adapter.rejudgeReadiness !== 'function') return {};
      try {
        const r = await timer.time('rejudge', () => adapter.rejudgeReadiness!(id));
        if (r === null || !r.applies || r.ord !== ord) return {};
        return { rejudge: { available: r.available, eligible: r.eligible, missing: r.missing } };
      } catch {
        // A failed read offers nothing; the engine still judges a `rejudge` sent anyway.
        return {};
      }
    };
    // (studio#923) A deliver gate whose delivery QE acceptance refuses offers the operator's skip IN
    // PLACE: `{approve: true, action: 'skip_qe', amend: <reason>, ord}` on this gate, labelled on
    // the run, every later gate and the delivery — never a relaunch. Read each time (a PASS
    // recorded since the pause withdraws it). Absent on every other gate.
    const skipQeAt = async (ord: number, run: SessionView | undefined): Promise<{ skipQe?: SkipQeOffer }> => {
      const gated = run?.units?.find((u) => u.ord === ord);
      if (gated === undefined || !isDeliverUnit(gated)) return {};
      if (run === undefined) return {};
      const decision = qeDecisionOf(run);
      if (decision === null || qeDecisionBypasses(decision)) return {};
      const check = await qeCheckOf(run);
      if (check === null || check.satisfied) return {};
      return {
        skipQe: {
          action: SKIP_QE_ACTION,
          reasonRequired: true,
          actor: 'human_operator',
          label: QE_SKIPPED_BY_OPERATOR_LABEL,
          qeAcceptance: check,
        },
      };
    };
    // (crew#1512, studio#1170) EVERY ANSWER THIS GATE TAKES NOW: the engine's own list (each candidate run
    // through its decision path's pre-checks), less what crew refuses itself (`crewGateActions`). Read each
    // time; absent only on an addon without the read. A failed or moved read gets one retry, then
    // a retryable 503 (crew#1579), so a skin cannot mistake an unavailable list for no capability.
    // crew#1634: a mismatch that cannot heal is not retryable: with no open gate row the ord comes from the
    // cache or the log while the engine names its cursor's (or 0), and an unknown run has no engine list at
    // all. Those answer the gate without `actions` (the old fallback); a thrown read stays a 503.
    const actionsAt = async (ord: number, run: SessionView | undefined, gateSeq: number | undefined): Promise<{ actions?: GateAction[]; planRev?: number } | null> => {
      if (typeof adapter.gateActions !== 'function') return {};
      let threw = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        let listed: Awaited<ReturnType<CoreAdapter['gateActions']>>;
        try {
          // (crew#1950) Its own read when none runs for this gate, else the next one (shared; it starts after this request).
          const shared = gateActionReads.read(id, { ord, gateSeq }, () => adapter.gateActions!(id));
          listed = await timer.time(shared.queued ? 'actions-next' : 'actions', () => shared.read);
        } catch {
          threw = true;
          continue;
        }
        if (listed === null) return {};
        if (listed.ord !== ord) continue;
        if (run === undefined) return {};
        const gated = run.units?.find((u) => u.ord === ord);
        return {
          actions: await timer.time('crew-actions', () => crewGateActions(run, gated, listed.gateKind, listed.actions, qeCheckOf)),
          ...(listed.planRev !== undefined ? { planRev: listed.planRev } : {}),
        };
      }
      // Persistent only if it still holds NOW: a gate that opened or advanced during the read shows as an open row on
      // this durable re-read, and that is a race, so 503 whatever the run snapshot says (it may predate the run).
      if (threw) return null;
      return (await timer.time('record', () => recordedOpenGate(id)))?.state === 'open' ? null : {};
    };
    const actionsUnavailable = {
      error: 'Gate actions unavailable: the engine\'s answers for this gate could not be read consistently — retry.',
      code: 'gate_actions_unavailable',
    };
    const unavailable503 = () => reply.header('Retry-After', '1').code(503).send(actionsUnavailable);
    // crew#1629: start the engine's action read immediately, alongside the other offers. Every
    // offer and the receipt use the run already in hand; the record/cache overlap reads stay separate.
    const offersAt = async (ord: number, run: SessionView | undefined, gateSeq: number | undefined) => {
      const gated = run?.units?.find((u) => u.ord === ord);
      const actions = actionsAt(ord, run, gateSeq);
      const [rejudge, skipQe, listed] = await Promise.all([rejudgeAt(ord, run), skipQeAt(ord, run), actions]);
      if (listed === null) return null;
      return { assurance: receiptOf(gated), ...rejudge, ...skipQe, ...listed };
    };
    // The record judges the cache (crew#1083 round 7): rows that disagree on the ord are 409
    // `gate_unknown` whether or not something is cached, and a cached entry is served — for its
    // presentation fields (prompt, choices, recommended) — only when its ord is the record's open
    // row's. With no open row the gate predates the engine's table and its record is the log
    // (FINDING-051): the entry is served while the run is still parked, so a restarted daemon does
    // not replay the log on every poll, and dropped once it is not (a late frame for an answered
    // gate). Any entry not served is dropped and the gate read from the record. Only an engine that
    // keeps no rows serves the cache unjudged.
    const recorded = await timer.time('record', () => recordedOpenGate(id));
    if (recorded?.state === 'ambiguous') {
      return reply.code(409).send({
        error: `Gate unknown: the engine's record shows gates open before units ${recorded.ords.join(' and ')} on this run, so the daemon cannot tell which one is open.`,
        code: 'gate_unknown',
      });
    }
    const cached = gateCache.get(id);
    if (cached) {
      const run = await runOf();
      const servable =
        recorded === null
        // (crew#1698) …and of the record's opening, when the row numbers it: a gate that re-opened at the
        // same ord while the pump was behind is not the cached one.
        || (recorded.state === 'open' && cached.ord === recorded.ord
          && (gateSeqOf(recorded.row['gate_seq']) === undefined || cached.gateSeq === gateSeqOf(recorded.row['gate_seq'])))
        || (recorded.state === 'none' && run?.session.status === 'awaiting_human');
      if (servable) {
        const offers = await offersAt(cached.ord, run, recorded?.state === 'open' ? gateSeqOf(recorded.row['gate_seq']) ?? cached.gateSeq : cached.gateSeq);
        if (offers === null) return unavailable503();
        // (crew#1698, codex delta) Beside an open durable row the opening is the ROW's only: a frame's number beside
        // an unnumbered row is one no answer could name (POST checks the row).
        const entry: Partial<Pick<typeof cached, 'gateSeq'>> & Omit<typeof cached, 'gateSeq'> = { ...cached };
        delete entry.gateSeq;
        const rowSeq = recorded?.state === 'open' ? gateSeqOf(recorded.row['gate_seq']) : cached.gateSeq;
        return { runId: id, ...entry, ...(rowSeq !== undefined ? { gateSeq: rowSeq } : {}), ...offers };
      }
      gateCache.forget(id);
    }

    // A miss is not evidence of anything on its own, so ask the run what it is doing before paying
    // to replay it. Only `awaiting_human` can have an open gate, and that answer is definitive:
    // every other status is a 404 that needs no log at all — which is also the overwhelmingly
    // common case here, since studio polls this route for runs that are merely finished.
    //
    // Reading status first is therefore CHEAPER than not reading it, the opposite of what the first
    // cut of this assumed: it trades one read of the run's view for replaying an entire event history,
    // and it was that skipped check which made a completed run answer 503 on any build without the
    // binding (CI caught it) — an error where the honest, knowable answer was "no gate".
    // The view is read after the record, from the store as it is now (crew#1775), so a gate row the
    // record shows open is never beside an older view of its run: the engine writes both in one commit.
    const run = await runOf();
    if (!run) return reply.code(404).send({ error: 'Run not found' });
    if (run.session.status !== 'awaiting_human') {
      return reply.code(404).send({ error: 'No open gate for this run' });
    }

    // DURABLE TRUTH FIRST (DES-PROJECT-001 §5.3): the engine persists the open prompt in
    // `interaction_requests`, written in the same transaction as the `awaiting_human` pause — so a
    // daemon restart reads it back instead of replaying the log; the replay stays the FALLBACK for
    // runs parked before the engine grew the table. `resolveOpenGate` is that one resolution, shared
    // with the POST route's `ord` check.
    let open: GateResolution;
    try {
      open = await timer.time('resolve', () => resolveOpenGate(id, timer));
    } catch (err) {
      // crew#2024: this run is parked and its log cannot be read now: "cannot tell", retryable, never "no gate".
      if (err instanceof RunHistoryUnreadable) return reply.code(503).send(gateHistoryUnreadableBody(err));
      throw err;
    }
    // The record judges what the resolver returns too (crew#1083 final review): a stale frame folded
    // into the cache after GET's record read — during the status read, before any hydration began,
    // so no revision guard ran — is a cache hit for the resolver. When the answer disagrees with
    // that read, the record is read once more (it may have moved on, legitimately, meanwhile): an
    // answer that matches it is served; otherwise the entry is dropped and the gate resolved once
    // more from the record, and if that still disagrees nothing verified is served.
    // (crew#1698, codex delta) The opening too, when the row numbers it: a stale frame of an earlier opening at the
    // same ord is the same disagreement.
    const sameOpening = (o: GateResolution, r: RecordedOpenGate | null): boolean => isOpenGate(o) && r?.state === 'open' && o.ord === r.ord
      && (gateSeqOf(r.row['gate_seq']) === undefined || o.gateSeq === gateSeqOf(r.row['gate_seq']));
    let record: RecordedOpenGate | null = recorded;
    if (recorded?.state === 'open' && isOpenGate(open) && !sameOpening(open, recorded)) {
      const now = await timer.time('record', () => recordedOpenGate(id));
      record = now;
      const matchesNow = (o: GateResolution): boolean => sameOpening(o, now);
      if (!matchesNow(open)) {
        gateCache.forget(id);
        try {
          open = await timer.time('resolve', () => resolveOpenGate(id, timer));
        } catch (err) {
          if (err instanceof RunHistoryUnreadable) return reply.code(503).send(gateHistoryUnreadableBody(err));
          throw err;
        }
        if (isOpenGate(open) && !matchesNow(open)) open = 'unstable';
      }
    }
    if (open === 'ambiguous') {
      // The engine's open gate rows disagree on the ord (crew#1083 round 5): say so, as a decision
      // naming either gate is told — never pick one.
      return reply.code(409).send({
        error: 'Gate unknown: the engine\'s record shows gates open before more than one unit on this run, so the daemon cannot tell which one is open.',
        code: 'gate_unknown',
      });
    }
    if (open === 'unstable') {
      // Live gate events kept landing while the record was read, so nothing was verified
      // (crew#1083 round 3). Retryable: the next read sees a quieter run.
      return reply.code(503).send({
        error: 'Gate unstable: live gate events kept landing while the daemon read this run\'s open gate — retry.',
        code: 'gate_unstable',
      });
    }
    if (open === 'no-log') {
      // Now — and only now — 503 is the honest answer: this run really is holding for a human, and
      // this build cannot say what it is asking. Distinct cause, distinct message; answering "no
      // gate" here would report a capability gap as a fact about the run (the FINDING-050 shape).
      return reply.code(503).send({
        error: 'Gate history is unavailable: this wicked-core build has no event-log read binding',
      });
    }
    if (open === null) {
      // Parked, with a history that records no open gate. Pre-log runs land here (their prompt is
      // genuinely lost), as does a gate whose `awaitingHuman` predates the log's retention.
      return reply.code(404).send({ error: 'No open gate for this run' });
    }
    const offers = await offersAt(open.ord, run, open.gateSeq);
    if (offers === null) return unavailable503();
    // (crew#1698, codex delta) Beside an open durable row, its opening only (see the cache-hit path above).
    if (record?.state === 'open') {
      const entry: Partial<Pick<typeof open, 'gateSeq'>> & Omit<typeof open, 'gateSeq'> = { ...open };
      delete entry.gateSeq;
      const rowSeq = gateSeqOf(record.row['gate_seq']);
      return { runId: id, ...entry, ...(rowSeq !== undefined ? { gateSeq: rowSeq } : {}), ...offers };
    }
    return { runId: id, ...open, ...offers };
  });

  // ── Elicitation (DES-002) ────────────────────────────────────────────────────
  //
  // GET returns the current pending elicitation prompt for a run (display-store read), or `null`
  // (a 200) when the run exists and has none open: "nothing open" is the normal answer for every
  // parked run a client polls, not an error (studio#984 logged one 404 per parked run per page load).
  // 404 stays for a run that does not exist. Every studio already reads "nothing open" as `null`.
  // POST resolves it: the body carries the elicitationId to guard against stale tabs,
  // the action (accept|decline|cancel), and — for accept — the operator's response.

  app.get(`${V}/runs/:id/elicitation`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const entry = elicitationCache.get(id);
    // `entry` already carries `runId`; return it directly to avoid TS2783
    // ("runId is specified more than once") from a redundant spread.
    if (entry) return entry;
    // Cache miss: check existence first — an unknown run is the only 404.
    // Use sessions() (IDs only) — cheaper than sessionsDetail() on this read path.
    const ids = await adapter.sessions();
    if (!ids.includes(id)) return reply.code(404).send({ error: 'Run not found' });
    // Durable probe (DES-PROJECT-001 §5.3): `interaction_requests` reserves kind `elicitation`.
    // The engine writes no elicitation rows yet — the LIVE elicitation wire is complete
    // (create → cache → resolve, crew#357/#358), but the durable half of the PROMPT is still
    // engine-side future work (wicked-core interaction.rs: "gate today; elicitation reserved") —
    // so this read is empty today; it exists so the cache is STRUCTURALLY a latency layer, and
    // the day the engine writes the rows, restart survival holds here exactly as it does for
    // gates, with no route change. Guarded like `runEvents`: a partial-stub adapter (tests) or
    // a pre-0.6.0 addon simply has no durable half.
    const durable =
      typeof adapter.interactionRequests === 'function'
        ? await adapter.interactionRequests(id, 'open')
        : null;
    const pending = durable?.find((r) => r.kind === 'elicitation');
    if (pending !== undefined) {
      return {
        runId: id,
        elicitationId: pending.id,
        message: pending.prompt,
        options: null,
        receivedAt: new Date(pending.created_at).toISOString(),
      };
    }
    return reply.code(200).type('application/json').send('null');
  });

  const ElicitationRespondSchema = z.strictObject({
    /** Guards against stale-tab submissions: must match the current elicitation's id. */
    elicitationId: z.string().min(1),
    action: z.enum(['accept', 'decline', 'cancel']),
    /** Required when action is "accept"; must be absent for decline/cancel. `response` answers a free-text or
     *  single-choice question; `values` (api-types 0.158.0) a multi-select one. */
    content: z.union([
      z.strictObject({ response: z.string().min(1) }),
      z.strictObject({ values: z.array(z.string().min(1)).min(1).max(100) }),
    ]).optional(),
  })
    .superRefine((val, ctx) => {
      if (val.action !== 'accept' && val.content !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['content'],
          message: 'content must only be provided when action is "accept"',
        });
      }
    });

  app.post(`${V}/runs/:id/elicitation`, async (req, reply) => {
    const { id } = req.params as { id: string };

    // 1. Validate body.
    const parsed = ElicitationRespondSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    const body = parsed.data;

    // 1b. Accept requires content (a response, or a multi-select's values) — validated here, before any state
    //     query, so the 400 is deterministic regardless of run-existence / cache state (P2).
    if (body.action === 'accept' && body.content === undefined) {
      return reply.code(400).send({ error: 'action:accept requires content.response' });
    }

    // 2. Existence check (IDs only — cheaper than sessionsDetail).
    const ids = await adapter.sessions();
    if (!ids.includes(id)) return reply.code(404).send({ error: 'Run not found' });

    // 3. Atomically take the pending elicitation.
    const taken = elicitationCache.take(id);
    if (!taken) return reply.code(409).send({ error: 'No pending elicitation for this run' });

    // 4. Stale-tab check: submitted elicitationId must match the one we just took.
    if (body.elicitationId !== taken.entry.elicitationId) {
      elicitationCache.restoreIfUnchanged(id, taken.entry, taken.gen);
      return reply
        .code(409)
        .send({ error: 'Elicitation superseded; fetch the current prompt and resubmit' });
    }

    // 5. Accept-specific validation.
    let response: string | null = null;
    let picked: string[] | null = null;
    if (body.action === 'accept') {
      const refuse = (error: string) => {
        elicitationCache.restoreIfUnchanged(id, taken.entry, taken.gen);
        return reply.code(400).send({ error });
      };
      const multi = taken.entry.multi;
      if (multi !== undefined) {
        // 5a. A multi-select is answered with `values`: distinct options, min..=max of them, sent in option order.
        if (body.content === undefined || !('values' in body.content)) return refuse('this question takes content.values (pick several)');
        const values = body.content.values;
        const options = taken.entry.options ?? [];
        if (values.some((v) => !options.includes(v))) return refuse('values must be among the allowed options');
        if (new Set(values).size !== values.length) return refuse('values must name each option once');
        if (values.length < multi.min || values.length > multi.max) return refuse(`pick ${multi.min} to ${multi.max} of the options`);
        picked = options.filter((o) => values.includes(o));
        response = JSON.stringify(picked);
      } else {
        // 5b. content.response must be present; `values` answers only a multi-select.
        if (body.content === undefined || !('response' in body.content)) return refuse('action:accept requires content.response');
        // 5c. Enum check: if the schema constrained the response, honour it.
        if (taken.entry.options !== null && !taken.entry.options.includes(body.content.response)) {
          return refuse('response must be one of the allowed options');
        }
        response = body.content.response;
      }
    }

    // 6. Forward to the actor.
    try {
      await adapter.resolveElicitation(id, taken.entry.elicitationId, body.action, response);
    } catch (err) {
      elicitationCache.restoreIfUnchanged(id, taken.entry, taken.gen);
      const code = err instanceof ElicitationUnsupportedError ? 501 : 500;
      return reply.code(code).send({ error: message(err) });
    }

    // 7. Done.
    audit.record('elicitation.resolved', actorOf(req), {
      runId: id,
      detail: { elicitationId: taken.entry.elicitationId, action: body.action },
    });
    // DC-S4a host: a free-text answer is words; a picked option (or a decline) is a `choice`.
    if (decisions !== null) {
      const hasOptions = taken.entry.options !== null;
      decisions.track(ingestDecision(decisions, {
        host: 'elicitation',
        actor: actorOf(req),
        words: response !== null && !hasOptions ? response : '',
        ...(picked !== null ? { choice: picked.join(', ') } : response !== null && hasOptions ? { choice: response } : body.action !== 'accept' ? { choice: body.action } : {}),
        projectId: projects.index.projectOf(id) ?? null,
        runId: id,
        elicitationId: taken.entry.elicitationId,
      }));
    }
    return { status: 'resolved' };
  });

  // The durable history of one run (FINDING-057).
  //
  // `/ws` is a live tap and explicitly replays nothing on late join, so until this route existed
  // the event log had exactly one reader — the gate route above, which reads it for a single
  // `awaitingHuman` frame and discards the rest. Everything else a run recorded (routing councils,
  // gate verdicts, per-unit cost) was write-only: observable if you happened to be attached while
  // it streamed, and unrecoverable afterwards. That makes an incident un-investigable and a run's
  // audit trail unciteable, which is the opposite of what a durable log is for.
  //
  // `type` filters server-side because the alternative is shipping an entire run's history to
  // answer "what did the gates decide" — the log already excludes high-volume frames
  // (`is_high_volume` drops CLI/chat deltas and terminal output), so what remains is the
  // lifecycle, but a long run is still thousands of frames.
  app.get(`${V}/runs/:id/events`, async (req, reply) => {
    const { id } = req.params as { id: string };
    // Fastify's default querystring parser yields a string for `?type=a` and an ARRAY for a
    // repeated `?type=a&type=b`. Typing it as `string` and calling `.split` would have thrown a
    // 500 on the repeated form — a caller asking for two types the obvious way.
    const { type } = req.query as { type?: string | string[] };

    // IDs only: this is an existence check, and `sessionsDetail()` would load and parse every
    // run's full unit detail to answer it — the same reason `/runs/:id/inject` uses `sessions()`.
    const ids = await adapter.sessions();
    if (!ids.includes(id)) {
      return reply.code(404).send({ error: 'Run not found' });
    }

    // crew#2024: a read the engine cannot vouch for (wicked-core#2052) is "cannot tell now", never a 500.
    let engineEvents: RecordedEvent[] | null;
    try {
      engineEvents = await adapter.runEvents(id);
    } catch (err) {
      return reply.code(503).send(historyUnreadableBody(id, err));
    }
    if (engineEvents === null) {
      // Same shape as the gate route's 503, and for the same reason: "no events" would report a
      // missing binding as a fact about the run. The run may well have a rich history.
      return reply.code(503).send({
        error: 'Run history is unavailable: this wicked-core build has no event-log read binding',
      });
    }
    // wicked-studio#284: the stall watchdog's frames are daemon-authored — the engine's log never
    // saw them — so a reloaded page used to lose the "needs you" facts the live socket carried.
    // Merge the remembered frames in capture order beside the engine's; they carry `daemon: true`
    // and no engine `seq`.
    const daemonFrames = runtime.stallFrames?.(id) ?? [];
    const events: Array<RecordedEvent | ServedStallFrame> =
      daemonFrames.length === 0
        ? engineEvents
        : withServedSeq([...engineEvents, ...daemonFrames].sort((a, b) => a.ts - b.ts));

    // An empty array here is a real answer, not a failure: runs that predate the log have no
    // history, and saying so is the honest response.
    // Both spellings of "several types" mean the same thing: `?type=a,b` and `?type=a&type=b`.
    // An empty filter (`?type=`, or only separators) is treated as NO filter rather than as a
    // filter matching nothing — "show me events of no type" is not a question anyone asks, and
    // answering it with an empty list looks identical to a run that recorded nothing.
    const names = (Array.isArray(type) ? type : type === undefined ? [] : [type])
      .flatMap((t) => t.split(','))
      .map((t) => t.trim())
      .filter(Boolean);
    const wanted = names.length > 0 ? new Set(names) : null;
    // DES-VOICE: a note said by voice reads "You (by voice)" on a reloaded thread too (this daemon's memory).
    const stamped = voiceInputs.stampHistory(id, events);
    const filtered = wanted ? stamped.filter((e) => wanted.has(e.type)) : stamped;
    return { runId: id, total: events.length, returned: filtered.length, events: filtered };
  });

  // ── Governance reads (crew#40) ──────────────────────────────────────────────

  // STEERING fold: the READ half of the old policy surface stays — retired-not-deleted means a
  // past gate decision citing a policy id must stay resolvable, and the engine keeps serving the
  // listing (as a thin shim over the unified store once the model merges). The WRITE half
  // (POST/DELETE below) answers 410 on a steering engine — see the fold comment there.
  app.get(
    `${V}/governance/policies`,
    { config: { manifest: { responseType: '{ policies: GovernancePolicy[] }', statusCodes: [200] } } },
    async () => {
      const policies = await adapter.listPolicies();
      return { policies };
    },
  );

  // The wiki BROWSE surface (wiki-mgmt): facet filters over the listed rows. EXACT matches by
  // design — unlike `/governance/rules/preview`, whose recall semantics treat an absent rule
  // facet as a wildcard (enforcement's question: "which rules apply HERE"), browse answers
  // "show me the rules TAGGED `layer=api`", and a wildcard rule flooding every layer filter
  // would bury the tagged ones. `?status=` keeps the AW-24 kill switch visible: every row keeps
  // its `retired` flag, and `retired`/`active` narrow to one side. Default is `all` — the
  // route's historical behavior, though pre-0.7.4 addons funnel the listing through recall and
  // return active rows only (the engine's fact to fix, not this filter's to mask).
  app.get(
    `${V}/governance/rules`,
    {
      config: {
        manifest: {
          responseType: '{ rules: ConformanceRule[] }',
          // 501: `?type=` on a pre-steering engine (wicked-core-ts < 0.7.5) — see the facet below.
          statusCodes: [200, 400, 501],
        },
      },
    },
    async (req, reply) => {
      const q = req.query as Record<string, string | string[] | undefined>;
      // Same normalization as `repoParam` below: first value of a repeated param, trimmed, and
      // an empty/whitespace value means "facet not given" rather than a filter matching nothing.
      const facet = (k: string): string | undefined => {
        const raw = q[k];
        const first = Array.isArray(raw) ? raw[0] : raw;
        const trimmed = first?.trim();
        return trimmed ? trimmed : undefined;
      };
      // Closed vocabularies reject loudly (400 names the valid set): `?severity=hihg` silently
      // matching nothing would read as "no critical rules" — an empty answer to a question the
      // caller didn't ask.
      const invalid = (name: string, got: string, valid: string) =>
        reply.code(400).send({ error: `${name} must be one of ${valid} (got \`${got}\`)` });
      const severity = facet('severity');
      if (severity !== undefined && !RULE_SEVERITIES.has(severity)) {
        return invalid('severity', severity, 'info|warn|error|critical');
      }
      const ruleType = facet('rule_type');
      if (ruleType !== undefined && !RULE_TYPES.has(ruleType)) {
        return invalid('rule_type', ruleType, 'pattern|policy');
      }
      // `?type=` — the STEERING facet (one Steering sub-page per type). Closed vocabulary, and
      // presence-gated on the steering engine: rows served by a pre-0.7.5 addon carry no
      // `steering_type`, so filtering them would answer "no <type> rules" to a question this
      // engine cannot answer — 501 ("upgrade the engine"), never an empty non-answer.
      const steeringType = facet('type');
      if (steeringType !== undefined && !STEERING_TYPES.has(steeringType)) {
        return invalid('type', steeringType, STEERING_TYPE_VALUES.join('|'));
      }
      if (steeringType !== undefined && !adapter.steeringSupported()) {
        return reply
          .code(501)
          .send({ error: new SteeringUnsupportedError('Filtering rules by steering type').message });
      }
      // `?include_retired=` — the boolean spelling of the retire filter (`true` ⇒ `all`,
      // `false` ⇒ `active`). Mutually exclusive with `?status=`: the two are one filter in two
      // spellings, and silently picking a winner when they contradict would answer a question
      // the caller didn't ask.
      const includeRetired = facet('include_retired');
      if (includeRetired !== undefined && includeRetired !== 'true' && includeRetired !== 'false') {
        return invalid('include_retired', includeRetired, 'true|false');
      }
      const statusGiven = facet('status');
      if (includeRetired !== undefined && statusGiven !== undefined) {
        return reply.code(400).send({
          error:
            'send `status` or `include_retired`, not both — they are two spellings of the same retire filter and can contradict',
        });
      }
      const status =
        statusGiven ?? (includeRetired === undefined ? 'all' : includeRetired === 'true' ? 'all' : 'active');
      if (!RULE_STATUSES.has(status)) {
        return invalid('status', status, 'active|retired|all');
      }
      const layer = facet('layer');
      // `since`/`until` (unix SECONDS, inclusive) date-bound the listed rows by each rule's
      // `created_at`. A present-but-non-integer bound is a 400. NOTE: `created_at` is wired-but-
      // pending a core-ts bump — it landed on the engine's `ConformanceRule` after the published
      // core-ts this daemon builds against, so on the current binding NO rule carries it and this
      // filter narrows to empty. The pass-through is verbatim (`listConformanceRules` returns the
      // parsed rows unchanged), so the bound starts working the moment crew re-pins to a core-ts
      // that surfaces it — a rule with no `created_at` is excluded, never dated with a fabricated now.
      const since = facet('since');
      const sinceSecs = parseUnixSecondsParam(since);
      if (sinceSecs === 'invalid') {
        return reply
          .code(400)
          .send({ error: `since must be a non-negative integer in unix seconds (got \`${since ?? ''}\`)` });
      }
      const until = facet('until');
      const untilSecs = parseUnixSecondsParam(until);
      if (untilSecs === 'invalid') {
        return reply
          .code(400)
          .send({ error: `until must be a non-negative integer in unix seconds (got \`${until ?? ''}\`)` });
      }
      const rules = (await adapter.listConformanceRules()).filter(
        (r) =>
          (severity === undefined || r.severity === severity) &&
          (ruleType === undefined || r.rule_type === ruleType) &&
          (layer === undefined || r.targets.layer === layer) &&
          // Absent `steering_type` reads as the engine's serde default (architecture) — a
          // steering engine always stamps it, but filter defensively over mixed-era rows.
          (steeringType === undefined || (r.steering_type ?? DEFAULT_STEERING_TYPE) === steeringType) &&
          // `retired` is absent on rows written before the field existed, which read as active.
          (status === 'all' || (status === 'retired') === (r.retired === true)) &&
          // Undated rules (every rule on a pre-bump core-ts) are excluded once a bound is set.
          withinDateRange(r.created_at, sinceSecs, untilSecs),
      );
      return { rules: rules.map((r) => ({ ...r, revision: ruleRevision(r) })) };
    },
  );

  app.get(`${V}/governance/claims`, async () => {
    const claims = await adapter.listConformanceClaims();
    return { claims };
  });

  // (crew#2155 slice C) The team's shared audit trail, decision ledger and broker ledger, read back from the team store.
  // Admin only (auth.ts: `team-audit` is an admin path for GET too): these name who did what. Bounded by the engine: a
  // window of at most 400 days (default the last 7), a page of at most 500, keyset paging by `cursor`.
  app.get(`${V}/team-audit/:kind`, { config: { manifest: { responseType: 'TeamAuditPage', statusCodes: [200, 400, 404, 409, 503] } } }, async (req, reply) => {
    const kind = (req.params as { kind: string }).kind;
    if (!Object.prototype.hasOwnProperty.call(TEAM_KIND_BY_NAME, kind)) return reply.code(404).send({ error: 'kind must be audit, decisions or broker' });
    const spec = auditTeamDbSpec(process.env, CoreAdapter.listTeamRecordsSupported());
    if (spec === null) return reply.code(409).send({ error: 'this daemon is not in the team profile (or its engine cannot read team records): there is no shared audit store to read' });
    const q = z.strictObject({
      since: z.coerce.number().int().nonnegative().optional(),
      until: z.coerce.number().int().nonnegative().optional(),
      actor: z.string().min(1).max(200).optional(),
      run: z.string().min(1).max(200).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      cursor: z.string().regex(/^\d{1,15}:[^\s]{1,300}$/).optional(),
    }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: q.error.message });
    const filter: Record<string, unknown> = {};
    if (q.data.since !== undefined) filter.since_ms = q.data.since;
    if (q.data.until !== undefined) filter.until_ms = q.data.until;
    if (q.data.actor !== undefined) filter.actor = q.data.actor;
    if (q.data.run !== undefined) filter.run_id = q.data.run;
    if (q.data.limit !== undefined) filter.limit = q.data.limit;
    if (q.data.cursor !== undefined) {
      const i = q.data.cursor.indexOf(':');
      filter.after = [Number(q.data.cursor.slice(0, i)), q.data.cursor.slice(i + 1)];
    }
    try {
      const page = await CoreAdapter.listTeamRecords(spec, TEAM_KIND_BY_NAME[kind as TeamKindName], filter);
      // Owner-only chat runs: no team record names a private chat run to a reader who is not its opener (admin included).
      const records = page.records.filter((r) => !frameHiddenFrom(chatRunPrivacy, r, actorOf(req).id));
      return { kind, records, ...(page.next !== undefined ? { next_cursor: `${page.next[0]}:${page.next[1]}` } : {}) };
    } catch (err) {
      const e = classifyTeamAuditError(err);
      return reply.code(e.status).send({ error: e.message });
    }
  });

  // Replay THIS daemon's governance dead-letter outbox into its own store — the
  // `wicked-crew governance replay` CLI (crew#495) as a route, so a skin can offer the repair
  // beside the count it shows (`/diagnostics.governance.deadletters`). `dryRun: true` folds the
  // outbox and moves nothing, and says up front whether a real replay could run at all
  // (`blocker`); a real replay drains exactly as the CLI does (archive first, entries that fail
  // go back onto the live outbox and stay dead letters). One replay at a time per daemon.
  let deadletterReplayInFlight = false;
  // (crew#2155) In the team profile the outbox is the write buffer for the shared store: the daemon drains
  // it itself (a boot drain, then a tick that backs off while the store is out of reach). Same replay as
  // the route below, same one-at-a-time flag.
  const teamStore = adapter.governanceStore ?? null;
  if (teamStore !== null && isUrlSpec(teamStore.dbPath)) {
    const storeDrain = createStoreDrain(teamStore, {
      onParked: (n, where) => console.warn(`[crew] ${n} governance record(s) failed ${POISON_AFTER} times and were parked in ${where} (not retried; inspect or replay them by hand)`),
    });
    const drain = createGovernanceAutoDrain({
      // The live outbox and any archive an interrupted replay left (governance-drain.ts): the engine owns the emit queue.
      files: () => storeDrain.files(),
      supported: () => CoreAdapter.replayEmitOutboxSupported(),
      drain: (file) => storeDrain.drain(file),
      busy: () => deadletterReplayInFlight,
      setBusy: (v) => {
        deadletterReplayInFlight = v;
      },
      onDrained: (c) => audit.record('governance.deadletters.drained', { id: 'daemon', kind: 'system', trust: 'admin' }, { detail: c }),
      onFailure: (m) => console.warn(`[crew] ${m}`),
    });
    drain.start();
    app.addHook('onClose', async () => drain.stop());
  }
  app.post(
    `${V}/governance/deadletters/replay`,
    {
      config: {
        manifest: {
          requestType: 'GovernanceReplayBody',
          responseType: 'GovernanceReplayOutcome',
          statusCodes: [200, 400, 409, 500, 501],
        },
      },
    },
    async (req, reply) => {
      const parsed = z.strictObject({ dryRun: z.boolean().optional() }).safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.message });
      const dryRun = parsed.data.dryRun === true;
      const store = adapter.governanceStore ?? null;
      if (store === null) {
        // crew#829: the refusal names the one-line fix; a replay is offered once the store exists.
        return reply.code(409).send({ error: `this daemon resolved no governance store — there is nothing to replay into; ${governanceStoreFix()}` });
      }
      const blocker = store.dbPath === ':memory:'
        ? 'the governance store is in-memory — name a durable store before replaying'
        : !CoreAdapter.replayEmitOutboxSupported()
          ? 'the installed engine cannot replay a dead-letter outbox — upgrade wicked-core-ts'
          : null;
      // Checked FIRST, for both modes: a running replay has renamed the live outbox to its archive,
      // so any read now would report a false zero while those dead letters are still in flight.
      if (deadletterReplayInFlight) return reply.code(409).send({ error: 'a dead-letter replay is already running' });
      const outbox = store.outboxPath;
      if (!existsSync(outbox)) {
        // No outbox = no dead letters: a zero outcome, never an error.
        const fold = await foldDeadletters(outbox);
        return {
          outbox, store: { path: store.displayPath, source: store.source }, archive: null,
          read: 0, replayed: 0, alreadyPresent: null, failed: 0, dryRun, note: null,
          ...(dryRun ? { fold } : {}), blocker,
        };
      }
      if (!dryRun && blocker !== null) return reply.code(blocker.startsWith('the installed engine') ? 501 : 409).send({ error: blocker });
      if (!dryRun) deadletterReplayInFlight = true;
      try {
        const { outcome } = await replayOutboxInto(outbox, store, { dryRun });
        if (!dryRun) {
          audit.record('governance.deadletters.replayed', actorOf(req), {
            detail: { read: outcome.read, replayed: outcome.replayed, failed: outcome.failed },
          });
        }
        return { ...outcome, blocker: dryRun ? blocker : null };
      } catch (err) {
        if (err instanceof GovernanceReplayUnsupportedError) return reply.code(501).send({ error: message(err) });
        if (err instanceof UsageError) return reply.code(409).send({ error: message(err) });
        return reply.code(500).send({ error: message(err) });
      } finally {
        if (!dryRun) deadletterReplayInFlight = false;
      }
    },
  );

  // Normalize a `?repo=` query: Fastify parses a repeated `?repo=a&repo=b` into a `string[]` (take
  // the first), and the value is TRIMMED so it's both validated and PASSED trimmed — a `?repo=%20x%20`
  // must not pass the guard then miss the registry lookup on whitespace (Copilot #227).
  const repoParam = (req: { query?: unknown }): string | undefined => {
    const raw = (req.query as { repo?: string | string[] } | undefined)?.repo;
    const first = Array.isArray(raw) ? raw[0] : raw;
    const trimmed = first?.trim();
    return trimmed ? trimmed : undefined;
  };
  // An unknown repo is the CALLER's error (404); a binding/parse failure is OURS (500). Don't collapse
  // them (Copilot #227). Core spells the not-found case `no registered repo '<ref>'`.
  const repoReadStatus = (msg: string): number => (/no registered repo/i.test(msg) ? 404 : 500);
  // crew#1359: a registered repo with no code graph yet is "not indexed", a 404 with a code, never a 500. Only a
  // CONFIRMED missing graph file says so (the engine resolves the path, `code_graph_db`); any other open failure (a
  // permissions problem, a path that is a directory) stays a server error, its detail in the log (xreview r1/r2).
  // studio#1402 (codex r1): for a file graph, "not indexed" needs BOTH the engine's own open failure (it reads `open
  // graph <db>: open estate store read-only at "<db>": storage error: unable to open database file: <db>`) and a
  // confirmed missing graph file. (core#2173) A team graph is never a file: the engine itself says whether it was
  // indexed, and one it cannot read is not "not indexed". Any other failure on such a repo (a binding drift, a bad
  // answer) stays a server error, never "not indexed".
  const repoNotIndexed = async (repo: string, msg: string): Promise<boolean> => {
    try {
      const entry = (await adapter.listRepos()).find((r) => r.id === repo || r.name === repo);
      return entry !== undefined && await confirmedMissingGraph(entry, msg, adapter);
    } catch {
      return false;
    }
  };
  const NOT_INDEXED = { error: 'this repository has no code graph yet: index it first', code: 'not_indexed' } as const;
  const notIndexedFailure = async (repo: string, msg: string): Promise<boolean> =>
    repoReadStatus(msg) === 500 && (await repoNotIndexed(repo, msg));
  const repoReadFailure = async (reply: FastifyReply, repo: string, err: unknown) => {
    const msg = message(err);
    if (await notIndexedFailure(repo, msg)) return reply.code(404).send(NOT_INDEXED);
    return reply.code(repoReadStatus(msg)).send({ error: msg });
  };

  app.get(`${V}/governance/coverage`, async (req, reply) => {
    // FINDING-009: with `?repo=<ref>`, report coverage over THAT repo's own code graph. The bare
    // endpoint reads the daemon store and reports a vacuous `coverage: 1.0` that names no repo — the
    // real gate lives per-repo. An unknown repo is an ERROR in core (never a silent vacuous report).
    const repo = repoParam(req);
    if (repo) {
      try {
        const report = await adapter.getCoverageReportForRepo(repo);
        return { report };
      } catch (err) {
        return repoReadFailure(reply, repo, err);
      }
    }
    const report = await adapter.getCoverageReport();
    return { report };
  });

  app.get(`${V}/governance/graph`, async (req, reply) => {
    // #122: node-count-by-kind summary of a repo's OWN code graph. Repo-scoped ONLY — there is no
    // meaningful daemon-wide graph view (the daemon store holds run/governance nodes, not a repo's
    // code graph), so a missing `?repo=` is a 400, an unknown repo a 404, a repo not indexed yet a 200 with no
    // kinds (studio#1402), and an engine/binding failure a 500 (not masked as 404).
    const repo = repoParam(req);
    if (!repo) {
      return reply.code(400).send({ error: 'governance/graph requires a ?repo=<ref>' });
    }
    try {
      const kinds = await adapter.getGraphKindsForRepo(repo);
      return { kinds };
    } catch (err) {
      // studio#1402: a known repo with no code graph yet is a state, not an error. The summary answers 200 with no
      // kinds and the reason (`code: 'not_indexed'`), so Repositories, Understand and a repository's page make no 404
      // per repo not indexed yet; every reader of `{ kinds }` draws "not built". An unknown id stays a plain 404.
      if (await notIndexedFailure(repo, message(err))) return { kinds: [], ...NOT_INDEXED };
      return repoReadFailure(reply, repo, err);
    }
  });

  // ── Governance writes (crew#42; STEERING fold) ─────────────────────────────

  // The OLD policy WRITE surface, folded into the unified rules routes (STEERING program): on a
  // steering engine (wicked-core-ts ≥ 0.7.5, where policy rows have MIGRATED into steering
  // rules) these answer 410 Gone with a pointer at the rules CRUD — the wire contract's honest
  // spelling of "this resource model no longer exists" (a silent alias would accept a write into
  // a store decide()/select() no longer read). On a PRE-steering engine the legacy behavior
  // stands untouched: folding before the model merges would strand policy writes with no unified
  // store to land in.
  //
  // The READ (`GET /governance/policies` above) deliberately stays: retired-not-deleted means
  // past decisions citing a policy id must stay resolvable, the engine keeps a read shim for
  // exactly that, and the released studio 0.4.2 still renders the listing.
  const policyWriteGone = (reply: FastifyReply, pointer: string) =>
    reply.code(410).send({
      error:
        'the policy model merged into steering rules (STEERING program): policies are now ' +
        `steering rules with effect/trigger/obligations/criteria as first-class fields — use ${pointer}`,
      see: pointer,
    });

  app.post(
    `${V}/governance/policies`,
    { config: { manifest: { statusCodes: [200, 400, 410] } } },
    async (req, reply) => {
      if (adapter.steeringSupported()) {
        return policyWriteGone(reply, `POST ${V}/governance/rules`);
      }
      try {
        const policy = req.body as import('../core/types.js').GovernancePolicy;
        await adapter.upsertPolicy(policy);
        audit.record('governance.policy.upserted', actorOf(req), { detail: { id: policy?.id } });
        return { status: 'ok' };
      } catch (err) {
        return reply.code(400).send({ error: message(err) });
      }
    },
  );

  // The steering fields a rule write may carry — the merged model's additions (STEERING). On an
  // engine that predates the model, `upsertConformanceRule` would ACCEPT the write and silently
  // drop every one of them (ConformanceRule has no `deny_unknown_fields`), persisting a rule
  // that recalls and enforces differently than the caller wrote — so their presence is gated
  // loudly (the extraWriteRoots doctrine): 501, upgrade the engine. A write WITHOUT them is the
  // legacy request and passes through on any engine.
  const STEERING_RULE_FIELDS = [
    'steering_type',
    'applies_to',
    'excludes',
    'weight',
    'effect',
    'trigger',
    'obligations',
    'criteria',
  ] as const;

  app.post(
    `${V}/governance/rules`,
    {
      config: {
        manifest: {
          requestType: 'ConformanceRule',
          // 501: the body carries steering fields but the installed engine predates the
          // steering model (wicked-core-ts < 0.7.5) and would silently drop them.
          statusCodes: [200, 400, 409, 501],
        },
      },
    },
    async (req, reply) => {
      const header = req.headers['if-match'];
      if (header !== undefined && (typeof header !== 'string' || !/^(?:"[a-f0-9]{16}"|[a-f0-9]{16})(?![\s\S])/u.test(header))) {
        return reply.code(400).send({ error: 'If-Match must be one rule revision from GET /governance/rules' });
      }
      const expectedRevision = header?.replaceAll('"', '');
      try {
        const rule = req.body as import('../core/types.js').ConformanceRule;
        if (!adapter.steeringSupported() && rule !== null && typeof rule === 'object') {
          const carried = STEERING_RULE_FIELDS.filter(
            (f) => (rule as unknown as Record<string, unknown>)[f] !== undefined,
          );
          if (carried.length > 0) {
            return reply.code(501).send({
              error:
                `${new SteeringUnsupportedError('Writing steering rule fields').message} — ` +
                `the installed engine would silently drop ${carried.map((f) => `\`${f}\``).join(', ')} ` +
                'and persist a rule that enforces differently than you wrote',
            });
          }
        }
        // DC-S3: `targets.project` and `supersedes` shipped with `considerRules` (wicked-core-ts
        // 0.7.35). An older engine would accept and drop them, so a project rule would land
        // everywhere: refuse, naming the fields (codex on DC-S3).
        if (!adapter.projectRulesSupported() && rule !== null && typeof rule === 'object') {
          const carried = [
            ...(rule.targets?.project !== undefined ? ['targets.project'] : []),
            ...(rule.supersedes !== undefined ? ['supersedes'] : []),
          ];
          if (carried.length > 0) {
            return reply.code(501).send({
              error:
                `the installed engine would silently drop ${carried.map((f) => `\`${f}\``).join(', ')} ` +
                'and land the rule everywhere; upgrade wicked-core-ts (>= 0.7.35)',
            });
          }
        }
        await adapter.upsertConformanceRule(rule, expectedRevision);
        audit.record('governance.rule.upserted', actorOf(req), { detail: { id: rule?.id } });
        // The write succeeded even if its readback is unavailable; only report a revision we read.
        let revision: string | undefined;
        try {
          const current = (await adapter.listConformanceRules()).find((r) => r.id === rule.id);
          if (current !== undefined) revision = ruleRevision(current);
        } catch { /* Readback failure does not undo the successful write. */ }
        return { status: 'ok', revision };
      } catch (err) {
        if (err instanceof RuleChangedError) return reply.code(409).send({ code: 'rule_changed', error: message(err), revision: err.revision });
        return reply.code(400).send({ error: message(err) });
      }
    },
  );

  // Retire, not delete. The record survives so past decisions citing it stay explicable; it just
  // stops being enforced (FINDING-038 — a mis-authored policy otherwise denied forever).
  app.delete(
    `${V}/governance/policies/:id`,
    { config: { manifest: { statusCodes: [200, 400, 404, 410] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      // Folded like the POST above: on a steering engine the migrated row retires through the
      // rules kill switch (same id — migration keeps ids stable so decision audits resolve).
      if (adapter.steeringSupported()) {
        return policyWriteGone(reply, `DELETE ${V}/governance/rules/${id}`);
      }
      try {
        const existed = await adapter.retirePolicy(id);
        if (!existed) return reply.code(404).send({ error: `policy '${id}' not found` });
        audit.record('governance.policy.retired', actorOf(req), { detail: { id } });
        return { status: 'retired', id };
      } catch (err) {
        return reply.code(400).send({ error: message(err) });
      }
    },
  );

  app.delete(`${V}/governance/rules/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const existed = await adapter.retireConformanceRule(id);
      if (!existed) return reply.code(404).send({ error: `conformance rule '${id}' not found` });
      audit.record('governance.rule.retired', actorOf(req), { detail: { id } });
      return { status: 'retired', id };
    } catch (err) {
      return reply.code(400).send({ error: message(err) });
    }
  });

  app.get(`${V}/governance/rules/preview`, async (req, reply) => {
    const q = req.query as Record<string, string | string[] | undefined>;
    try {
      const rules = await adapter.recallRulesPreview(q);
      return { rules };
    } catch (err) {
      return reply.code(400).send({ error: message(err) });
    }
  });

  // ── Workflow viewer + builder (crew#44) ───────────────────────────────────

  // (crew#718) Start the engine's verdict pass at registration, so every SYNC reader of
  // `listWorkflows()` / `getWorkflow()` (the deliver resolver, the acceptance fold, the launch
  // lookup) sees the judged catalog from the first request rather than after the first catalog GET.
  // The pass is memoized: the handlers below await the same promise.
  // Guarded like `listWorkflows` at :1110 — the endpoint-manifest collector registers these routes
  // against a partial adapter that carries neither.
  if (typeof (adapter as Partial<CoreAdapter>).workflowCatalog === 'function') {
    void adapter.workflowCatalog().catch((err: unknown) => {
      app.log.warn(`wicked-crew: the workflow overlay could not be judged (${message(err)}); the catalog lists what parsed`);
    });
  }

  // (crew#718) The catalog is what the ENGINE will honour, not what parses as `{id, phases[]}`.
  // A drop-in core refused at boot ("gate evaluates nothing: …") used to be listed here and
  // offered in studio's selector, and the launch then 400'd `unknown workflow` — the operator
  // learnt about it only from the failed launch. `workflowCatalog()` asks core's own validator:
  // the refused def leaves `workflows` (so it cannot be launched) and appears in `unavailable`
  // with core's verbatim reason (so its author is told why, and what to fix).
  app.get(`${V}/workflows`, async () => {
    const { workflows, unavailable } = await adapter.workflowCatalog();
    return { workflows, unavailable };
  });

  // wf-catalog (api-types 0.168.0): the workflows as a categorised catalog with the requesting
  // operator's usage. Metadata is the ONE data module (`workflow-catalog/catalog-data.ts`); what a
  // workflow is and does stays on its def; usage is derived from the runs and the launch trail.
  app.get(
    `${V}/workflows/catalog`,
    { config: { manifest: { responseType: 'WorkflowCatalogResponse | WorkflowCatalogV2Response', statusCodes: [200, 400, 503] } } },
    async (req, reply) => {
    const raw = (req.query as { projectId?: unknown } | undefined)?.projectId;
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > 200)) {
      return reply.code(400).send({ error: '`projectId` must be a string' });
    }
    // DES-CATALOG-002 §4.1: `v=2` answers the catalog by verb; anything else but an absent `v` is a 400, so v1 stays
    // exactly as it was for every caller that sends none.
    const version = (req.query as { v?: unknown } | undefined)?.v;
    if (version !== undefined && version !== '1' && version !== '2') {
      return reply.code(400).send({ error: '`v` must be 1 or 2' });
    }
    const projectId = typeof raw === 'string' && raw !== '' ? raw : null;
    const { workflows } = await adapter.workflowCatalog();
    let presets: Preset[] = [];
    // v2 serves only presets it actually read (an unknown project's global ones included); no read at all is a 503.
    let presetsRead = true;
    try {
      presets = await adapter.listPresets(projectId ?? undefined);
    } catch (err) {
      // An unknown project: the global presets (built-in attribution and saved ones still hold, agy r1).
      // An engine without presets lists the served defs only. Either way, said once in the log.
      app.log.warn(`workflows/catalog: the presets could not be read${projectId !== null ? ` for project ${projectId}` : ''} (${message(err)}); v1 lists ${projectId !== null ? 'the global ones' : 'the served workflows only'}, v2 answers 503 if no presets read succeeds`);
      presetsRead = false;
      if (projectId !== null) {
        try {
          presets = await adapter.listPresets();
          presetsRead = true;
        } catch {
          presets = [];
        }
      }
    }
    const views = await adapter.sessionsDetail();
    // codex r1: date terminal runs that have no `run.ended` entry from their event log, as GET /runs
    // does, so the median does not depend on which read came first. Only THIS principal's completed
    // runs can reach a median, so only they are read (Copilot).
    const me = actorOf(req).id;
    await backfillEndedAt(views.filter((v) => v.session.status === 'completed' && runTimingIndex.principalFor(v.session.id) === me));
    const runs: CatalogRun[] = views.map((view) => ({
      id: view.session.id,
      workflow: runIdentityOf(view).name,
      projectId: projects.index.projectOf(view.session.id) ?? null,
      status: view.session.status,
      createdAt: runTimingIndex.createdAtFor(view.session.id),
      endedAt: runTimingIndex.endedAtFor(view.session.id),
      retryOf: retryIndex.retryOfFor(view.session.id),
      principal: runTimingIndex.principalFor(view.session.id),
    }));
    if (version === '2') {
      // v2 fails closed (codex r2): a catalog read without the project's presets or the phase catalog would show checks
      // and a revision a launch could not honour. v1 keeps its fallback below.
      let entries: import('../core/types.js').CatalogEntry[];
      try {
        entries = await adapter.catalog();
      } catch (err) {
        return reply.code(503).send({ code: 'catalog_unavailable', error: `the catalog could not be read: ${message(err)}` });
      }
      if (!presetsRead) return reply.code(503).send({ code: 'catalog_unavailable', error: 'the presets could not be read' });
      return buildWorkflowCatalogV2({
        defs: workflows, presets, entries, actorId: me, projectId,
        runs: runs.map((r) => {
          const shape = runTimingIndex.shapeOf(r.id);
          return shape === undefined ? r : { ...r, shape: { card: shape.card, option: shape.option } };
        }),
      });
    }
    const body: WorkflowCatalogResponse = buildWorkflowCatalog({
      defs: workflows, presets, runs, actorId: me, projectId,
      // The same rule as `GET /health.capabilities.apps.turns`.
      appsByChat: runtime.apps !== undefined && runtime.apps.turns !== null,
    });
    return body;
    },
  );

  /**
   * (DES-CATALOG-002 §2.3, api-types 0.192.0 `DetectShapeRequest` → `ShapeGuess`) Free words typed into the `/` list
   * that match no command: the words layer, then (unless `seat: false`) the hidden `detect-shape` turn on one seat,
   * validated, cross-checked and banded. A person's route: it spends a seat's turn, and it proposes and starts nothing.
   */
  const detectService = new DetectService({
    turn: seatTurn({
      adapter,
      roster: rosterWithStanding,
      timeoutMs: DETECT_TIMEOUT_MS,
      outputOf: async (runId) => {
        const view = await adapter.runView(runId);
        const unit = view?.units.find((u) => u.ord === 1) ?? view?.units[0];
        return view !== undefined && unit !== undefined ? adapter.workOutput(coreUnitId(runId, unit)) : null;
      },
    }),
    cancelRun: async (runId) => {
      await adapter.cancelRun(runId);
    },
    catalog: async (projectId) => {
      const served = await servedFor(shapeReads, projectId ?? undefined);
      const status = (card: string, option: string | null): 'available' | 'coming_soon' | 'unavailable' =>
        resolveOption(card, option, served)?.resolved.status ?? 'unavailable';
      // The detect turn launches repo-less and project-less: the global rows (and the project's) are what could shadow it.
      // A read that fails is a shadow: the seat is not asked (codex r7).
      const detectShadowed = await shadowCheck(async () => [...(await adapter.listPresets()), ...(projectId !== null ? await adapter.listPresets(projectId) : [])]);
      return { rev: served.rev, status, available: (card, option) => status(card, option) === 'available', detectShadowed };
    },
    costOf: async (runId) => {
      const view = await adapter.runView(runId);
      return view === undefined ? null : runCostFromEvents(view, (await adapter.runEvents(runId)) as Array<Record<string, unknown>>);
    },
    audit: (row) => audit.record('workflow.detect', { id: row.actor, kind: 'human', trust: 'operator' }, { ...(row.runId !== null ? { runId: row.runId } : {}), detail: { ...row } }),
    // A detect-shape run's id carries its fence (mcp/run-fence.ts), across a restart.
    newId: () => fencedRunId(),
    log: (m) => app.log.warn(m),
  });
  const DetectSchema = z.strictObject({
    text: z.string().max(DETECT_MAX_CHARS),
    seat: z.boolean().optional(),
    projectId: z.string().trim().min(1).max(200).optional(),
  });
  app.post(
    `${V}/workflows/catalog/detect`,
    { config: { manifest: { requestType: 'DetectShapeRequest', responseType: 'ShapeGuess', statusCodes: [200, 400, 403, 409, 503] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!isHumanOperator(actor)) {
        return reply.code(403).send({ code: 'detect_refused', error: `only a person asks what job their words are (you are ${actor.kind}/${actor.trust})` });
      }
      const parsed = DetectSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
      const out = await detectService.detect({ text: parsed.data.text, ...(parsed.data.seat !== undefined ? { seat: parsed.data.seat } : {}), projectId: parsed.data.projectId ?? null }, actor);
      return reply.code(out.code).send(out.body);
    },
  );

  app.get(`${V}/workflows/:id`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const workflow = adapter.getWorkflow(id);
    if (!workflow) {
      return reply.code(404).send({ error: `workflow '${id}' not found` });
    }
    // humanGates: the phases that will PAUSE for a person even under humanConfirm:none (core#208).
    // Surfaced so an operator can see a workflow's gates BEFORE launching it (FINDING-023).
    return { workflow, humanGates: humanGatePhaseIds(workflow) };
  });

  // (X-MIG M11) User-authored workflow defs are retired: a user saves a PRESET — catalog steps the
  // engine composes and governs — with `PUT /presets/:name`. A def posted here would be a free-form
  // def the engine no longer keeps, so the route answers 410 with the replacement.
  app.post(`${V}/workflows`, async (_req, reply) => {
    return reply.code(410).send({
      error: 'POST /workflows is retired: save a preset instead (PUT /api/v1/presets/:name with {steps})',
      replacement: 'PUT /api/v1/presets/:name',
    });
  });

  // Save an inline script under the state-home-derived scripts root and return its path.
  // Tool-executor phases use the returned path as their command.
  app.post(`${V}/scripts`, async (req, reply) => {
    const body = req.body as { name?: unknown; content?: unknown; lang?: unknown };
    if (typeof body.name !== 'string' || typeof body.content !== 'string') {
      return reply.code(400).send({ error: '`name` and `content` are required strings' });
    }
    if (!SAFE_REPO_NAME.test(body.name) || body.name.length > 128) {
      return reply.code(400).send({ error: 'Script name must start with a letter/digit and contain only letters, digits, dots, hyphens, and underscores' });
    }
    const lang = (body.lang as string | undefined) ?? 'bash';
    if (!['bash', 'python', 'sh'].includes(lang)) {
      return reply.code(400).send({ error: '`lang` must be bash | python | sh' });
    }
    try {
      const path = await adapter.saveScript(body.name, body.content, lang as 'bash' | 'python' | 'sh');
      return reply.code(201).send({ path });
    } catch (err) {
      return reply.code(500).send({ error: message(err) });
    }
  });

  // ── Domain-model browser (crew#44) — RETIRED ──────────────────────────────
  // This read `<daemon cwd>/.wicked-estate/requirements/requirements_graph.json`. A requirements
  // graph lives in its repository's estate store now (operator ruling 2026-10-31) and has a
  // repository: `GET /repos/:id/domain-graph` and `GET /repos/:id/requirements` read it. Answering
  // from a file here would serve a stale graph forever, so the route says where to go instead.
  app.get(`${V}/domain-graph`, async (_req, reply) =>
    reply.code(410).send({
      error:
        'The daemon-wide domain graph is retired: a requirements graph belongs to a repository and lives in its estate store. Read GET /api/v1/repos/:id/domain-graph or GET /api/v1/repos/:id/requirements.',
      code: 'movedToRepository',
    }),
  );

  // ── Per-repo domain graph ─────────────────────────────────────────────────
  // The graph is read from the repo's estate store through the engine (operator ruling 2026-10-31:
  // never a JSON file in the repo). Coverage stats come from the live estate store via
  // `wicked-core coverage --json` (not a cached file).

  app.get(`${V}/repos/:id/domain-graph`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;

    const dbPath = codeGraphDbOr503(repo, reply);
    if (dbPath === null) return reply;
    const built = await codeGraphBuiltOr500(repo, dbPath, adapter, reply);
    if (built === null) return reply;

    // Coverage from the live estate store — computed by wicked-core governance layer.
    let coverage: unknown = null;
    if (built) {
      try {
        const { stdout } = await execCapped(
          process.env['WICKED_CORE_EXE'] ?? 'wicked-core',
          ['coverage', '--db', dbPath, '--json'],
          { timeout: 20_000, cwd: repo.root_path },
        );
        coverage = JSON.parse(stdout) as unknown;
      } catch (err) {
        // The bare `catch {}` here claimed "store not yet indexed" for EVERY failure — a comment
        // asserting a diagnosis the code never checked. An output overflow, a timeout and a missing
        // binary all became a silent null, so the panel showed "no coverage" for reasons that are
        // not the same problem and do not have the same fix (FINDING-016, and FINDING-050's shape:
        // distinct causes collapsed into one outcome).
        //
        // Coverage stays optional — this endpoint must not 500 because the store is not indexed yet,
        // which is a legitimate and common state. But a cause that is NOT that gets said out loud.
        if (err instanceof ExecOutputTooLarge) {
          req.log.warn({ err: err.message }, 'coverage output exceeded the buffer cap');
        } else if (!(err instanceof SyntaxError)) {
          req.log.debug({ err: message(err) }, 'coverage unavailable');
        }
      }
    }

    try {
      const read = await readRequirementsGraph(repo, adapter);
      return { graph: read.graph, coverage };
    } catch (err) {
      const status = codeGraphErrorStatus(err);
      return reply.code(status ?? 500).send({ error: message(err) });
    }
  });

  // ── Repo code graph (via wicked-estate graph-view) ──────────────────────────
  // Delegates to the estate CLI so the query goes through the proper service
  // layer (store-seam aware, overlay edges included). Postgres-safe.

  // ── Requirements management (server-side search over requirements_graph.json +
  //    operator overrides sidecar; see api/requirements.ts) ─────────────────────
  const ReqQuerySchema = z.object({
    q: z.string().optional(),
    risk: z.enum(['risk', 'no-risk']).optional(),
    category: z.enum(['functional', 'config-data']).optional(),
    mismatch: z.enum(['yes', 'no']).optional(),
    domain: z.string().optional(),
    offset: z.coerce.number().int().min(0).prefault(0),
    limit: z.coerce.number().int().min(1).max(200).prefault(50),
  }).strict();
  // (J6 K1) A person's Confirm or Reject on the 1.2.0 domain model: core writes the ruling and rebuilds the model
  // (`Core.domainRuling`), so the next read shows it. The engine refuses by name (a stale statement, one that changed
  // since it was shown, one already settled), and nothing is written then.
  const DomainRulingSchema = z.strictObject({
    statement: z.string().trim().min(1).max(500).optional(),
    target: z.string().trim().min(1).max(1000).optional(),
    expect: z.string().trim().min(1).max(200).optional(),
    expectTarget: z.string().trim().min(1).max(200),
    action: z.enum(['confirm', 'reject']),
    note: z.string().trim().min(1).max(2000).optional(),
  }).refine((b) => (b.statement === undefined) !== (b.target === undefined), {
    path: ['statement'],
    error: 'name one statement or one target',
  }).refine((b) => b.statement === undefined || b.expect !== undefined, {
    path: ['expect'],
    error: 'a statement ruling carries the statement key it was shown (expect)',
  }).refine((b) => b.target === undefined || b.action === 'confirm', {
    path: ['action'],
    error: 'a target is confirmed (its lines make no business decision); a statement is what gets rejected',
  }).refine((b) => b.action !== 'reject' || b.note !== undefined, {
    path: ['note'],
    error: 'say why the statement is wrong (note)',
  });
  app.post(
    `${V}/repos/:id/requirements/rulings`,
    { config: { manifest: { requestType: 'DomainRulingBody', responseType: 'DomainRulingResponse', statusCodes: [200, 400, 403, 404, 409, 500, 501] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const actor = actorOf(req as { actor?: import('../core/types.js').Actor });
      if (!isHumanOperator(actor)) {
        return reply.code(403).send({ code: 'ruling_refused', error: `a ruling on the domain model is a person's call (you are ${actor.kind}/${actor.trust}); nothing was written` });
      }
      const repo = (await adapter.listRepos()).find((r) => r.id === id);
      if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
      const parsed = DomainRulingSchema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send(invalidBody(parsed.error, 'Invalid ruling'));
      let raw: string;
      try {
        raw = await adapter.domainRuling(repo.id, rulingRequestOf(parsed.data as DomainRulingBody, actor.id));
      } catch (err) {
        const msg = message(err);
        if (err instanceof DomainRulingUnsupportedError) return reply.code(501).send({ code: 'engine_too_old', error: msg });
        return reply.code(500).send({ code: 'engine', error: msg });
      } finally {
        // The ruling may have been written even when the answer did not arrive: the next read rebuilds its index.
        forgetRequirementsReads(repo);
      }
      const answer = rulingAnswerOf(raw);
      if (answer.status === 200) audit.record('requirements.ruling', actor, { detail: { repoId: repo.id, subject: answer.body.ruling.subject, id: answer.body.ruling.id, action: answer.body.ruling.action } });
      return reply.code(answer.status).send(answer.body);
    },
  );

  app.get(`${V}/repos/:id/requirements`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    const parsed = ReqQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid query'));
    }
    let page: Awaited<ReturnType<typeof listRequirements>>;
    let coverage: Awaited<ReturnType<typeof listRequirementsRead>>['coverage'] = null;
    try {
      ({ page, coverage } = await listRequirementsRead(repo, parsed.data, adapter));
    } catch (err) {
      // wicked-core#406: a CURRENT engine with no repo-graph root is a 503, not a 500.
      const status = codeGraphErrorStatus(err);
      if (status === null) throw err;
      return reply.code(status).send({ error: message(err) });
    }
    if (page === null) {
      // Not generated yet is a state, typed by `code`, not a refusal (lane repo-page). It says how
      // far the repository is ("23% real requirements · 4397 placeholders";
      // wicked-core#1233), from the very engine read the page used, when it has a store to count.
      // A 200, not a 404 (studio#986): a repository nobody has generated requirements for is a normal
      // answer, and studio reads it for every such repository on each page. `code` is the discriminator;
      // the 404 stays only for a repository that is not registered (no `code`).
      return reply.code(200).send({
        ...REQUIREMENTS_NOT_GENERATED,
        ...(coverage === null ? {} : { coverage }),
      });
    }
    // Overrides keyed by ids the corpus no longer mints (an estate id-scheme migration re-keys
    // method/field SymbolIds) would otherwise vanish without a trace — the count is on the page
    // AND in the log, because the operator who edited them is not the one reading the response.
    if ((page.orphanedOverrides ?? 0) > 0) {
      req.log.warn(
        { repo: id, orphanedOverrides: page.orphanedOverrides },
        'requirements_overrides.json holds keys matching no requirement — stale after a re-index/migration; re-run the annotation workflow, then re-apply or delete them',
      );
    }
    return page;
  });

  // J6 M1: PUT /repos/:id/requirements/minimum is gone with the minimum (a domain model has no share to reach).

  app.get(`${V}/repos/:id/requirements/:key`, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    let decoded: string;
    try {
      decoded = decodeURIComponent(key);
    } catch {
      return reply.code(400).send({ error: 'Malformed requirement key encoding' });
    }
    let detail: Awaited<ReturnType<typeof getRequirement>>;
    try {
      detail = await getRequirement(repo, decoded, adapter);
    } catch (err) {
      // wicked-core#406: a CURRENT engine with no repo-graph root is a 503, not a 500.
      const status = codeGraphErrorStatus(err);
      if (status === null) throw err;
      return reply.code(status).send({ error: message(err) });
    }
    if (detail === null) return reply.code(404).send({ error: 'Requirement not found' });
    return { requirement: detail };
  });

  const ReqPatchSchema = z.strictObject({
    title: z.string().min(1).max(500).optional(),
    notes: z.string().max(5000).optional(),
    status: z.enum(['active', 'deprecated', 'review']).optional(),
    risk: z.boolean().optional(),
  })
    // `.strict()` BEFORE `.refine()`: the refine runs on the parsed object, so with stripping still
    // in effect `{"title":"x","note":"y"}` would pass the non-empty check having silently discarded
    // the edit the caller cared about. Every field here is optional, which is exactly the shape
    // FINDING-031 makes dangerous.
    .refine((b) => Object.keys(b).length > 0, { error: 'empty patch' });
  app.patch(`${V}/repos/:id/requirements/:key`, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    const parsed = ReqPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid patch'));
    }
    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(key);
    } catch {
      return reply.code(400).send({ error: 'Malformed requirement key encoding' });
    }
    let detail: Awaited<ReturnType<typeof patchRequirement>>;
    try {
      detail = await patchRequirement(repo, decodedKey, parsed.data, adapter);
    } catch (err) {
      // wicked-core#406: a CURRENT engine with no repo-graph root is a 503, not a 500.
      const status = codeGraphErrorStatus(err);
      if (status === null) throw err;
      return reply.code(status).send({ error: message(err) });
    }
    if (detail === null) return reply.code(404).send({ error: 'Requirement not found' });
    return { requirement: detail };
  });

  // wicked-core#1698: retire a requirement whose code was deleted (the engine flags it `unindexed`), so a re-map
  // stops listing it. The engine's own command does the write; the id is never reused.
  app.post(`${V}/repos/:id/requirements/:key/retire`, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(key);
    } catch {
      return reply.code(400).send({ error: 'Malformed requirement key encoding' });
    }
    let outcome: Awaited<ReturnType<typeof retireRequirement>>;
    try {
      outcome = await retireRequirement(repo, decodedKey, adapter);
    } catch (err) {
      const status = codeGraphErrorStatus(err);
      if (status !== null) return reply.code(status).send({ error: message(err) });
      return reply.code(500).send({ error: `${decodedKey} could not be retired: ${message(err)}` });
    }
    if (outcome === 'not_found') return reply.code(404).send({ error: 'Requirement not found' });
    if (outcome === 'not_unindexed') {
      return reply.code(409).send({
        error: `${decodedKey} is not listed as no longer in the code, so it cannot be retired. Only a requirement whose code was deleted can be. If its code was deleted, map ${repo.name} again, then retire it.`,
      });
    }
    if (outcome === 'engine_too_old') {
      return reply.code(409).send({
        error: 'The installed wicked-core cannot retire requirements yet. Update wicked-core, then try again.',
      });
    }
    return { retired: decodedKey };
  });

  const repoGraphReads = new Map<string, ReturnType<typeof readRepositoryGraph>>();
  app.get(
    `${V}/repos/:id/graph`,
    { config: { manifest: { responseType: 'RepoGraphResponse', statusCodes: [200, 404, 409, 500, 503] } } },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;

    const dbPath = codeGraphDbOr503(repo, reply);
    if (dbPath === null) return reply;
    const built = await codeGraphBuiltOr500(repo, dbPath, adapter, reply);
    if (built === null) return reply;
    if (!built) {
      // `graph: null` alone cannot tell "not indexed" from "empty" (F-2R2-005): say WHY, with the
      // same finding text the repos wire carries when the engine has one.
      const finding = (repo.findings ?? []).find(
        (f) => f.code === 'in_tree_code_graph_ignored' || f.code === 'code_graph_root_unresolvable',
      );
      const unbuilt: RepoGraphReply = {
        graph: null,
        reason:
          finding?.message ??
          `no code graph has been built for '${repo.name}' yet (nothing at ${dbPath}) — run onboarding ` +
            `(POST /api/v1/repos/${repo.id}/onboard) to index it`,
        ...(finding !== undefined ? { finding } : {}),
      };
      return reply.send(unbuilt);
    }

    try {
      const settings = await adapter.getSettings();
      const q = req.query as { focus?: string; limit?: string };
      const parsedLimit = q.limit !== undefined ? Number.parseInt(q.limit, 10) : NaN;
      const nodeLimit = String(
        Number.isFinite(parsedLimit) && parsedLimit > 0 && parsedLimit <= 1000
          ? parsedLimit
          : settings.graphNodeLimit,
      );
      const args = ['graph-view', '--limit', nodeLimit, '--db', dbPath];
      // FOCUS (ego-graph) mode: seed the slice from one symbol and expand its
      // neighbourhood — the navigation primitive (estate graph-view --focus).
      if (q.focus !== undefined && q.focus.trim() !== '') {
        args.push('--focus', q.focus.trim());
      }
      // Whole-graph `totals` beside the served slice (crew#505 / F-RC1-100; api-types 0.38.0):
      // `graph-view --limit` emits only the slice, so `stats` alone read "my repo has 150 symbols".
      // Share identical overlapping reads only after repository access and
      // graph checks. A later visit reads the current map, even after failure.
      const exe = estateExe();
      const key = JSON.stringify([repo.id, repo.root_path, exe, args]);
      let pending = repoGraphReads.get(key);
      if (!pending) {
        pending = readRepositoryGraph(exe, repo.root_path, dbPath, args)
          .finally(() => { repoGraphReads.delete(key); });
        repoGraphReads.set(key, pending);
      }
      const { stdout, statsOut } = await pending;
      const raw = JSON.parse(stdout) as {
        nodes: Array<Omit<CodeGraphData['nodes'][number], 'kind'> & { kind: unknown; score: number }>;
        edges: Array<{ src: string; tgt: string }>;
      };
      const nodes = raw.nodes.map(({ kind, ...node }) => ({
        ...node,
        // Estate serializes custom symbol kinds as Rust's externally tagged Other variant.
        kind: typeof kind === 'string' ? kind
          : kind !== null && typeof kind === 'object' && 'other' in kind && typeof kind.other === 'string'
            ? kind.other : 'other',
      }));
      const fileCount = new Set(raw.nodes.map((n) => n.file)).size;
      const totals = statsOut === null ? undefined : parseEstateTotals(statsOut);
      const built: RepoGraphReply = {
        graph: {
          nodes,
          edges: raw.edges,
          stats: { nodeCount: raw.nodes.length, edgeCount: raw.edges.length, fileCount },
          ...(totals !== undefined ? { totals } : {}),
        },
      };
      return reply.send(built);
    } catch (err) {
      return reply.code(500).send({ error: message(err) });
    }
    },
  );

  // ── Git history (last 20 commits via git log) ─────────────────────────────

  // ── Blast radius for a symbol (via wicked-estate blast-radius --json).
  //    Carries the honesty contract through: dependents PLUS the count of references
  //    no resolver bound (ENGINE-CONTRACT §2.1 — repeat sites of an already-bound
  //    relationship are not counted, so 0 is legitimate for a fully-resolved symbol).
  //    When non-zero, an empty dependents list must never read as "safe to change".
  app.get(`${V}/repos/:id/graph/blast-radius`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as { name?: unknown; id?: unknown };
    if (typeof q.name !== 'string' || q.name.trim() === '') {
      return reply.code(400).send({ error: 'name query parameter required' });
    }
    // SymbolIds are opaque and can contain spaces. Never turn a malformed id into a name-wide query.
    if (q.id !== undefined && (
      typeof q.id !== 'string' || !q.id || q.id !== q.id.trim() || q.id.startsWith('-') || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(q.id)
    )) {
      return reply.code(400).send({ error: 'expected a single nonempty symbol id' });
    }
    const target = q.id === undefined ? q.name.trim() : { id: q.id };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;
    const dbPath = codeGraphDbOr503(repo, reply);
    if (dbPath === null) return reply;
    const built = await codeGraphBuiltOr500(repo, dbPath, adapter, reply);
    if (built === null) return reply;
    if (!built) {
      return reply.code(404).send({ error: 'Code graph not built for this repo yet' });
    }
    try {
      // crew#1556: join every page's dependents and freshness; other fields are the last page's.
      return reply.send(
        await readBlastRadiusPages('wicked-estate', target, dbPath, { timeout: 30_000, cwd: repo.root_path }),
      );
    } catch (err) {
      return reply.code(500).send({ error: message(err) });
    }
  });

  // R3 (ship-prove-3): what a delivering launch on this repo would push and where — read by the
  // SAME origin preflight the deliver gate card uses (crew#730), so the launch composer cannot
  // promise "opens a PR" on an origin that can never carry one. Read-only: one
  // `git remote get-url --push origin` in the registered checkout; nothing is pushed or probed.
  app.get(
    `${V}/repos/:id/deliver-target`,
    { config: { manifest: { responseType: 'DeliverTargetResponse', statusCodes: [200, 404] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const repo = deliverRepoFor(await adapter.listRepos(), id);
      if (repo === undefined) return reply.code(404).send({ error: `Repo ${id} not found` });
      const originUrl = repo.root_path === '' ? null : await readDeliverOriginUrl(repo.root_path);
      // crew#720: the provider credential preflight, so a launch can say "not configured" up front.
      // crew#940: with a push identity configured, only that account's own gh login counts. Settings
      // that cannot be read leave it unconfigured (GH_ACCOUNT decides), as at launch.
      let configured = '';
      try {
        configured = deliverIdentityFor(await adapter.getSettings(), id).login;
      } catch {
        configured = '';
      }
      // (crew#2011) The declared forge hosts decide the origin's adapter, as at launch; (crew#2032) `null` = unknown.
      const forgeHosts = await declaredForgeHosts();
      const identity = pushIdentityOf(configured);
      const credentials = await deliverCredentialsProbe(originUrl, process.env, undefined, identity, forgeHosts, undefined, await adoConnectionFor(originUrl, forgeHosts));
      return reply.send({ repo: repo.id, ...deliverTargetView(originUrl, forgeHosts), credentials });
    },
  );

  // (operator order 2026-12-05) Connect a forge by its own sign-in, then check access live: reads only, through the same
  // sign-in and push identity the deliver phase uses (nothing is pushed or opened).
  app.get(
    `${V}/repos/:id/access-check`,
    // A person's only (api/auth.ts HUMAN_ONLY_RULES): it reads what the daemon's forge sign-in can do.
    { config: { manifest: { responseType: 'RepoAccessCheckResponse', statusCodes: [200, 403, 404, 503] } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const repo = deliverRepoFor(await adapter.listRepos(), id);
      if (repo === undefined) return reply.code(404).send({ error: `Repo ${id} not found` });
      // (crew#2083) A self-managed GitLab's own token prefix, as its GitLab sources name it, is masked in the forge's words.
      // Sources crew cannot read leave that prefix unknown: nothing is probed or read then, rather than read unmasked.
      let tokenPrefixes: string[];
      try {
        tokenPrefixes = gitlabTokenPrefixes((await runtime.mcpRegistryStore?.read())?.servers ?? []);
      } catch {
        return reply.code(503).send({ error: 'crew could not read its data sources, so it cannot tell which token prefixes to hide in the forge’s words; nothing was checked' });
      }
      const originUrl = repo.root_path === '' ? null : await readDeliverOriginUrl(repo.root_path);
      let configured = '';
      try {
        configured = deliverIdentityFor(await adapter.getSettings(), repo.id).login;
      } catch {
        configured = '';
      }
      const forgeHosts = await declaredForgeHosts();
      const identity = pushIdentityOf(configured);
      const credentials = await deliverCredentialsProbe(originUrl, process.env, undefined, identity, forgeHosts, undefined, await adoConnectionFor(originUrl, forgeHosts));
      // gh as the push identity the preflight just judged; glab with its allowlisted environment (core/glab-env.ts).
      const execs = runtime.accessExecs ?? { gh: pinnedGhExec(async () => identity), ado: defaultAdoHelperExec, glab: defaultGlabExec };
      return reply.send({ repo: repo.id, ...(await repoAccessCheck(originUrl, forgeHosts ?? [], repo.root_path === '' ? tmpdir() : repo.root_path, credentials, execs, tokenPrefixes)) });
    },
  );

  // `?limit=` (1..500, default 20): the repo page shows the latest 20; its "Show all" asks for more.
  const GitHistoryQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(500).prefault(20),
  }).strict();
  app.get(`${V}/repos/:id/git-history`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;
    const query = GitHistoryQuerySchema.safeParse(req.query);
    if (!query.success) {
      return reply.code(400).send(invalidBody(query.error, 'Invalid query'));
    }

    try {
      const { stdout } = await execCapped(
        'git',
        ['log', '--pretty=format:%H\x1f%h\x1f%s\x1f%an\x1f%ar', '-n', String(query.data.limit)],
        { timeout: 10_000, cwd: repo.root_path },
      );
      const commits = stdout.trim().split('\n').filter(Boolean).map((line) => {
        const parts = line.split('\x1f');
        return {
          sha:      parts[0] ?? '',
          shortSha: parts[1] ?? '',
          message:  parts[2] ?? '',
          author:   parts[3] ?? '',
          date:     parts[4] ?? '',
        };
      });
      return reply.send({ commits });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return reply.code(500).send({ error: 'git executable not found on server' });
      }
      const msg = message(err);
      if (msg.includes('not a git repository') || msg.includes('does not have any commits')) {
        return reply.send({ commits: [] });
      }
      return reply.code(500).send({ error: msg });
    }
  });

  // ── Git contributors (top 10 by commit count via git shortlog) ─────────────

  app.get(`${V}/repos/:id/contributors`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const repos = await adapter.listRepos();
    const repo = repos.find((r) => r.id === id);
    if (!repo) return reply.code(404).send({ error: `Repo ${id} not found` });
    if (refusedMissingFolder(repo, reply)) return reply;

    try {
      const { stdout } = await execCapped(
        'git',
        ['shortlog', '-sne', '-n', '--no-merges', 'HEAD'],
        { timeout: 10_000, cwd: repo.root_path },
      );
      // Output: "  42\tFull Name <email@example.com>"
      const contributors = stdout.trim().split('\n').filter(Boolean).slice(0, 10).map((line) => {
        const m = line.match(/^\s*(\d+)\s+(.+?)\s+<([^>]+)>/);
        if (!m) return null;
        return { commits: parseInt(m[1] ?? '0', 10), name: m[2] ?? '', email: m[3] ?? '' };
      }).filter((c): c is { commits: number; name: string; email: string } => c !== null);
      return reply.send({ contributors });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return reply.code(500).send({ error: 'git executable not found on server' });
      }
      const msg = message(err);
      // "ambiguous argument 'HEAD'" means no commits yet; treat as empty list
      if (
        msg.includes('not a git repository') ||
        msg.includes('does not have any commits') ||
        msg.includes("ambiguous argument 'HEAD'") ||
        msg.includes('unknown revision')
      ) {
        return reply.send({ contributors: [] });
      }
      return reply.code(500).send({ error: msg });
    }
  });

  // ── PTY terminal sessions (DES-TERMINAL-001 §6) ────────────────────────────
  // Open a PTY → its id. Drive it over the per-terminal WS `/ws/terminals/:id`;
  // raw output arrives there. `governed` defaults to `true` (the gate-hook-routed
  // default, §7) — an ungoverned operator shell must pass `governed:false` EXPLICITLY.
  app.post(`${V}/terminals`, async (req, reply) => {
    const parsed = OpenTerminalSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    const b = parsed.data;
    try {
      const id = await adapter.openTerminal(b.cwd, b.cmd, b.cols, b.rows, b.governed ?? true);
      return reply.code(201).send({ id });
    } catch (err) {
      // Core rejects a bad cwd / spawn failure — a client error, not a 500.
      return reply.code(400).send({ error: message(err) });
    }
  });

  // crew#615: sign a seat out without the client composing the command. The daemon runs the
  // ENGINE's own `logout_invocation` for that seat (already prefixed with the seat's configuration
  // root; the daemon never synthesizes one) in a governed PTY, and answers the terminal id — the
  // CLI's output streams over `/ws/terminals/:id`. The seat's credential probe is re-run when the
  // terminal exits, so the roster's `signed_in` follows the outcome instead of waiting out the
  // probe's TTL.
  // DES-seats-page Q3 (operator, 2026-10-12): studio never handles credentials — a sign-in is a
  // command the operator runs in their own terminal (`RosterSeat.login_invocation`), so the
  // `POST /seats/:cli/login` PTY route is deleted. This logout route stays only while studio's
  // Configuration page still calls it; it goes with that page's Log out terminal (studio S2).
  for (const action of ['logout'] as const) {
    app.post(
      `${V}/seats/:cli/${action}`,
      { config: { manifest: { requestType: 'SeatSessionBody', responseType: 'SeatSessionResponse', statusCodes: [201, 400, 403, 404] } } },
      async (req, reply) => {
        const { cli } = req.params as { cli: string };
        const parsed = SeatSessionSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
        }
        const seat = rosterWithStanding().find((s) => s.key === cli);
        if (seat === undefined) return reply.code(404).send({ error: `unknown seat: ${cli}` });
        const field = seat.logout_invocation;
        const invocation = typeof field === 'string' ? field.trim() : '';
        if (invocation === '') {
          return reply.code(404).send({
            error: `seat ${cli} has no ${action} command: the engine roster carries no ${action}_invocation for it (its CLI documents none)`,
          });
        }
        // Subscribe BEFORE the spawn: a short command can exit before `openTerminal` resolves, and
        // its exit must still re-probe and release the listener (codex review).
        let termId: string | null = null;
        const exitedEarly = new Set<string>();
        const done = (): void => {
          stop();
          rosterWithStanding.reprobe?.(cli);
        };
        const stop = adapter.onEvent((event) => {
          if (event.type !== 'terminalExited' || typeof event.id !== 'string') return;
          if (termId === null) exitedEarly.add(event.id);
          else if (event.id === termId) done();
        });
        try {
          termId = await adapter.openTerminal(homedir(), ['sh', '-lc', invocation], parsed.data.cols ?? 100, parsed.data.rows ?? 30, true);
        } catch (err) {
          stop();
          return reply.code(400).send({ error: message(err) });
        }
        terminals.started(termId, actorOf(req));
        if (exitedEarly.has(termId)) done();
        return reply.code(201).send({ terminalId: termId, cli, action });
      },
    );
  }

  registerSeatContainerLoginRoutes(app, {
    adapter, rosterWithStanding, containerStatus, seatHealth, seatLoginDeps, terminals, parseSession: (body) => SeatSessionSchema.safeParse(body),
  });

  // Resize a live terminal's PTY.
  app.post(`${V}/terminals/:id/resize`, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ResizeTerminalSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(invalidBody(parsed.error, 'Invalid request body'));
    }
    try {
      const status = await adapter.resizeTerminal(id, parsed.data.cols, parsed.data.rows);
      return reply.send({ status });
    } catch (err) {
      // Unknown / already-closed terminal id → 404, not 500.
      return reply.code(404).send({ error: message(err) });
    }
  });

  // Close a live terminal (kill child, join reader). A second close of an
  // already-gone terminal 404s rather than 500s.
  app.post(`${V}/terminals/:id/close`, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const status = await adapter.closeTerminal(id);
      return reply.send({ status });
    } catch (err) {
      return reply.code(404).send({ error: message(err) });
    }
  });

  // ── System settings ──────────────────────────────────────────────────────────
  // The store is SHARED with the skin (crew#323): beside the engine's own keys it round-trips
  // the studio's `studio.*` preference blobs verbatim — see `CrewSystemSettings`'s index
  // signature in core/types.ts, which states that rather than leaving it to a client comment.
  // crew#494 (F-007 — FIX-IT-ALL L10-6): the System page showed a LITERAL settings path; the daemon
  // now says where its settings file actually is (`WICKED_CREW_SYSTEM_SETTINGS` honoured) as the
  // additive `path` (api-types 0.38.0 `SettingsResponse.path?`; adjudicated §4.6 — `path`, not
  // `settings_path`).
  // crew#2013: `environment` names the Advanced settings the host environment pins (read-only in studio).
  app.get(`${V}/settings`, async () => ({ settings: await adapter.getSettings(), path: settingsFilePath(), environment: pinnedEnvSettings() }));
  // studio#1324: whether this daemon's port starts at login (`serve --install-service`), for Settings' status row. The
  // port is the one this daemon listens on (the default when it is not listening, as under inject).
  app.get(`${V}/settings/start-on-login`, { config: { manifest: { responseType: 'StartOnLoginStatus', statusCodes: [200] } } }, async () => {
    const bound = app.server.address();
    return startOnLoginStatus(bound !== null && typeof bound === 'object' ? bound.port : DEFAULT_DAEMON_PORT, runtime.startOnLogin?.platform, runtime.startOnLogin?.home);
  });

  // The demo video's palette from the studio skin (operator 2026-10-14): read-only, derived from `studio.appearance`;
  // garden's demo stage and interactive's re-cuts read it as their default colours.
  app.get(`${V}/appearance/video-palette`, { config: { manifest: { responseType: 'VideoPaletteResponse', statusCodes: [200] } } },
    async () => videoPalette((await adapter.getSettings())['studio.appearance']));

  app.put(`${V}/settings`, async (req, reply) => {
    const patch = req.body as Partial<import('../core/types.js').CrewSystemSettings>;
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      return reply.code(400).send({ error: 'body must be a JSON object' });
    }
    if (Object.hasOwn(patch, 'graphNodeLimit')) {
      const limit = patch.graphNodeLimit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 20 || limit > 500) {
        return reply.code(400).send({ error: 'graphNodeLimit must be an integer between 20 and 500' });
      }
    }
    // Council size + spawn stagger (operator ruling 2026-10-11, wicked-core#888).
    if (Object.hasOwn(patch, 'councilSize') && !isCouncilSize(patch.councilSize)) {
      return reply.code(400).send({ error: 'councilSize must be an integer between 1 and 9' });
    }
    if (Object.hasOwn(patch, 'councilSpawnStaggerMs') && !isCouncilStaggerMs(patch.councilSpawnStaggerMs)) {
      return reply
        .code(400)
        .send({ error: 'councilSpawnStaggerMs must be an integer between 0 and 30000' });
    }
    // Advanced settings (crew#2013): each is exported as an env variable the engine or crew reads
    // (core/env-settings.ts). A bad value is a 400 naming the key; `null` clears the key. They
    // change what helpers can see and reach (the inherit toggle hands a helper this computer's own
    // accounts), so only a PERSON may change them: a worker's bearer gets 403.
    const advancedNamed = ADVANCED_ENV_KEYS.filter((k) => Object.hasOwn(patch, k));
    for (const key of advancedNamed) {
      const v = (patch as Record<string, unknown>)[key];
      if (v === null) continue;
      const problem = envSettingProblem(key, v);
      if (problem !== null) return reply.code(400).send({ error: problem });
    }
    if (advancedNamed.length > 0 && !isHumanOperator(actorOf(req))) {
      return reply.code(403).send({ error: `Only a person can change the advanced settings (${advancedNamed.join(', ')})` });
    }
    // A key the host environment pins is read-only: the environment wins, never silently overridden.
    {
      const pinned = pinnedEnvSettings();
      const key = Object.keys(patch).find((k) => isEnvSettingKey(k) && pinned[k] !== undefined);
      if (key !== undefined && isEnvSettingKey(key)) {
        const env = pinned[key]!.env;
        return reply.code(409).send({
          error: `${key} is set by this computer's environment (${env.join(', ')}); change it there`,
          code: 'env_pinned',
          key,
          env,
        });
      }
    }
    if (Object.hasOwn(patch, 'worker_config_root')) {
      const root = patch.worker_config_root;
      if (typeof root !== 'string' || (root !== '' && !isAbsolute(root))) {
        return reply.code(400).send({
          error: 'worker_config_root must be an absolute path, or "" for the default (~/.wicked-worker)',
        });
      }
      // (crew#1323) A worker's CLI runs the hooks its config folder names, so choosing that folder is a person's.
      const refused = hostProgramRefusal(actorOf(req), "choose the folder the workers' CLIs read their configuration from (worker_config_root)");
      if (refused !== null) return reply.code(403).send(refused);
    }
    // There is NO skills setting (skills keystone, codex round 5): the skills root is
    // `<state home>/skills`, full stop — `skills_root` is retired (a configurable root let a PUT
    // aim seeding at `~/.codex/skills`), and the v3 `skills_mirror` knob was withdrawn before it
    // (design v3.2 §1: wicked never writes into the user's CLI directories). A client still sending
    // either is an unknown key, dropped and NAMED in the audit entry like any other.
    // workerStallMinutes (crew#287): the stall watchdog's silence threshold. Bounded to a day —
    // a huge value is "off in practice", which should be a deliberate choice, not a typo.
    if (Object.hasOwn(patch, 'workerStallMinutes')) {
      const mins = patch.workerStallMinutes;
      if (typeof mins !== 'number' || !Number.isInteger(mins) || mins < 1 || mins > 1440) {
        return reply
          .code(400)
          .send({ error: 'workerStallMinutes must be an integer between 1 and 1440' });
      }
    }
    // The escalation ladder's knobs (crew#341). This trio lets the PLATFORM touch runs, so a
    // typo must be a 400, never a silently-dropped key that leaves the operator believing they
    // armed (or disarmed) automatic recovery. `workerStallEscalateMinutes: 0` is the explicit
    // OFF spelling — the shipped default is ON at 30 (perf#4), so 0 is how an operator disarms.
    if (Object.hasOwn(patch, 'workerStallEscalateMinutes')) {
      const mins = patch.workerStallEscalateMinutes;
      if (typeof mins !== 'number' || !Number.isInteger(mins) || mins < 0 || mins > 1440) {
        return reply.code(400).send({
          error: 'workerStallEscalateMinutes must be an integer between 0 (escalation off) and 1440',
        });
      }
    }
    if (Object.hasOwn(patch, 'workerStallEscalateAction')) {
      const a = patch.workerStallEscalateAction;
      if (a !== 'reassign' && a !== 'notify') {
        return reply
          .code(400)
          .send({ error: "workerStallEscalateAction must be 'reassign' or 'notify'" });
      }
    }
    // workerSilentTurnMinutes (crew#972): the silent-turn rung; 0 = off. Same 400-not-drop posture.
    if (Object.hasOwn(patch, 'workerSilentTurnMinutes')) {
      const mins = patch.workerSilentTurnMinutes;
      if (typeof mins !== 'number' || !Number.isInteger(mins) || mins < 0 || mins > 1440) {
        return reply.code(400).send({
          error: 'workerSilentTurnMinutes must be an integer between 0 (off) and 1440',
        });
      }
    }
    if (Object.hasOwn(patch, 'workerStallMaxEscalations')) {
      const n = patch.workerStallMaxEscalations;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) {
        return reply
          .code(400)
          .send({ error: 'workerStallMaxEscalations must be an integer between 1 and 10' });
      }
    }
    if (Object.hasOwn(patch, 'deliverAuthorNoreply') && typeof patch.deliverAuthorNoreply !== 'boolean') {
      return reply.code(400).send({ error: 'deliverAuthorNoreply must be a boolean' });
    }
    // deliverIdentityLogin (crew#549): the login the deliver phase must push as. A typo here
    // would be an identity the script can never match — every delivery would refuse — so an
    // invalid value is a 400, never a silently-dropped key. `''` clears it (back to GH_ACCOUNT).
    // A LOGIN, never a token: the same validator the deliver script's splice uses.
    if (Object.hasOwn(patch, 'deliverIdentityLogin')) {
      const login = patch.deliverIdentityLogin;
      if (typeof login !== 'string' || (login !== '' && !isGitHubLogin(login.trim()))) {
        return reply.code(400).send({
          error:
            'deliverIdentityLogin must be a GitHub login (letters, digits and single hyphens, '
            + 'up to 39 characters), or "" to fall back to the GH_ACCOUNT environment variable. '
            + 'It is a login, never a token — the credential stays in gh\'s keyring or GH_TOKEN.',
        });
      }
      if (typeof login === 'string') patch.deliverIdentityLogin = login.trim();
    }
    // deliverIdentityByRepo (crew#737): repo id → a GitHub login, each checked like
    // deliverIdentityLogin; an entry of '' removes that repo's pin. A typo is a 400 naming the repo.
    if (Object.hasOwn(patch, 'deliverIdentityByRepo')) {
      const m = patch.deliverIdentityByRepo as unknown;
      if (m === null || typeof m !== 'object' || Array.isArray(m)) {
        return reply.code(400).send({ error: 'deliverIdentityByRepo must be an object of repo id → GitHub login' });
      }
      const kept: Record<string, string> = {};
      for (const [repo, login] of Object.entries(m as Record<string, unknown>)) {
        if (typeof login !== 'string' || (login.trim() !== '' && !isGitHubLogin(login.trim()))) {
          return reply.code(400).send({ error: `deliverIdentityByRepo.${repo} must be a GitHub login (letters, digits and single hyphens, up to 39 characters), or "" to use the daemon-wide identity` });
        }
        if (login.trim() !== '') kept[repo] = login.trim();
      }
      patch.deliverIdentityByRepo = kept;
    }
    // forgeHosts (crew#2011): the hosts the operator declares a forge. A host that routes a delivery to the wrong adapter
    // (or none) is a refused or misdirected pull request, so an invalid value is a 400 naming why, never a dropped key.
    if (Object.hasOwn(patch, 'forgeHosts')) {
      const hosts = forgeHostsFrom(patch.forgeHosts);
      if (!hosts.ok) return reply.code(400).send({ error: hosts.error });
      patch.forgeHosts = hosts.value;
    }
    // deliverDefault (crew#393): the repo-scoped launch delivery default. Two values only —
    // this knob decides whether completed code runs open PRs, so a typo must be a 400, never
    // a silently-dropped key that leaves the operator believing they flipped it.
    if (Object.hasOwn(patch, 'deliverDefault')) {
      const d = patch.deliverDefault;
      if (d !== 'pr' && d !== 'none') {
        return reply
          .code(400)
          .send({ error: "deliverDefault must be 'pr' or 'none'" });
      }
    }
    // powerModeDefault (api-types 0.149.0, program DES-POWER-MODE): a boolean only. It decides how every
    // later New job runs, so a typo is a 400 and only a PERSON may change it (a worker's bearer gets 403).
    if (Object.hasOwn(patch, 'powerModeDefault')) {
      if (typeof patch.powerModeDefault !== 'boolean') {
        return reply.code(400).send({ error: 'powerModeDefault must be true or false' });
      }
      if (!isHumanOperator(actorOf(req))) {
        return reply.code(403).send({ error: 'Only a person can change the power mode default (powerModeDefault)' });
      }
    }
    // standInReview (DES-STANDIN-001 §4, K2a): 'ask' | 'always'. 'always' is a person's standing consent to stand-in
    // checks on every later job (labelled everywhere, never independent), so a typo is a 400 and only a PERSON may
    // change it (a worker's bearer gets 403): a worker may only inherit the consent a person gave.
    if (Object.hasOwn(patch, 'standInReview')) {
      if (!isStandInReview(patch.standInReview)) {
        return reply.code(400).send({ error: "standInReview must be 'ask' or 'always'" });
      }
      if (!isHumanOperator(actorOf(req))) {
        return reply.code(403).send({ error: 'Only a person can change stand-in review (standInReview)' });
      }
    }
    // newWorkSeats (F1/F2): which seats new chats and jobs are drawn from (`core/job-seats.ts`). A list of seat keys,
    // or null for the default rule; a person's choice only (a worker's bearer gets 403).
    if (Object.hasOwn(patch, 'newWorkSeats')) {
      if (patch.newWorkSeats !== null && !isSeatKeyList(patch.newWorkSeats)) {
        return reply.code(400).send({ error: 'newWorkSeats must be a list of seat keys (at most 64), or null' });
      }
      if (!isHumanOperator(actorOf(req))) {
        return reply.code(403).send({ error: 'Only a person can change which seats new work uses (newWorkSeats)' });
      }
    }
    // qeAcceptance (api-types 0.120.0): 'required' | 'off' only. 'off' skips QE acceptance on every
    // launch that requires it (labelled with the setting), so a typo must be a 400, never a dropped key.
    // Turning it off waives an assurance instrument on every launch after it, so only a PERSON may
    // change it (the predicate the watch switches use); a worker's bearer gets 403.
    if (Object.hasOwn(patch, 'qeAcceptance')) {
      const q = patch.qeAcceptance;
      if (q !== 'required' && q !== 'off') {
        return reply.code(400).send({ error: "qeAcceptance must be 'required' or 'off'" });
      }
      if (!isHumanOperator(actorOf(req))) {
        return reply.code(403).send({ error: 'Only a person can change QE acceptance (qeAcceptance); a worker or system actor cannot' });
      }
    }
    // onboardingAutoCapture (crew#552): whether a completed onboarding chains capture-learnings.
    if (Object.hasOwn(patch, 'onboardingAutoCapture') && typeof patch.onboardingAutoCapture !== 'boolean') {
      return reply.code(400).send({ error: 'onboardingAutoCapture must be true or false' });
    }
    // baseSkillRef / baseSkillPolicy (crew#554 / wicked-core#468): the discipline skill EVERY
    // governed unit is told to follow, and what a snapshot without it means. Both decide whether
    // launches carry the directive or are refused at intake, so a typo is a 400, never a silently
    // dropped key. The name is exported to the engine verbatim: a skill-name shape only.
    if (Object.hasOwn(patch, 'baseSkillRef')) {
      const r = patch.baseSkillRef;
      if (typeof r !== 'string' || !BASE_SKILL_REF_SHAPE.test(r.trim())) {
        return reply.code(400).send({
          error: 'baseSkillRef must be a skill name (lowercase letters, digits, "-", "_", ":", ".", up to 128 chars — e.g. "wicked-garden-governed-worker"), or "" to turn the base skill off',
        });
      }
    }
    if (Object.hasOwn(patch, 'baseSkillPolicy')) {
      const p = patch.baseSkillPolicy;
      if (typeof p !== 'string' || !BASE_SKILL_POLICIES.has(p)) {
        return reply.code(400).send({
          error: "baseSkillPolicy must be 'require' — the only policy (the engine refuses launches at intake until the published snapshot holds the base skill); 'warn' was deleted in crew 0.7.35: it ran seats UNGROUNDED. Set baseSkillRef \"\" to turn the base skill off explicitly",
        });
      }
    }
    // Skin-owned keys (crew#323): allowed through, but VALIDATED rather than trusted. The
    // daemon does not read these values, so the only two things it can check are the two that
    // can hurt it — a value it cannot persist, and a value big enough to bloat settings.json.
    // Both answer 400 naming the key: silence is exactly what made #323 invisible for a whole
    // campaign of appearance work.
    const studioKeys = Object.keys(patch).filter((k) => STUDIO_SETTINGS_KEY.test(k));
    for (const key of studioKeys) {
      const value = (patch as Record<string, unknown>)[key];
      // `undefined` from a throwing/circular value AND from a value JSON.stringify simply
      // drops (a function, a symbol) — both are unpersistable, both are refused.
      let encoded: string | undefined;
      try {
        encoded = JSON.stringify(value);
      } catch {
        encoded = undefined;
      }
      if (encoded === undefined) {
        return reply.code(400).send({ error: `${key} must be a JSON-serializable value` });
      }
      const bytes = Buffer.byteLength(encoded, 'utf8');
      if (bytes > STUDIO_SETTINGS_MAX_BYTES) {
        return reply.code(400).send({
          error: `${key} is ${bytes} bytes of JSON, over the ${STUDIO_SETTINGS_MAX_BYTES}-byte per-key cap on studio.* settings`,
        });
      }
    }
    // The watch registry's switches (DES-TRIGGER-REGISTRY-001 §4.2, TR-W5a): only `enabled` and
    // `threshold` of a shipped entry, and `llm`. Turning a watcher off is the one way to make the
    // platform stop telling the operator something, so only a PERSON may do it — the "human"
    // predicate decision capture uses; a worker's bearer gets 403. A bad patch is a 400 naming the
    // key (never a silent drop), and the daemon stamps who changed what and when.
    let watchNext:
      | ((current: import('../core/types.js').CrewSystemSettings) => import('wicked-crew-api-types').WatchSettings)
      | undefined;
    if (Object.hasOwn(patch, 'watch')) {
      const actor = actorOf(req);
      if (!isHumanOperator(actor)) {
        return reply.code(403).send({ error: 'Only a person can change what is watched (watch.* settings); a worker or system actor cannot' });
      }
      const registry = runtime.watchRegistry?.() ?? null;
      if (registry === null) {
        return reply.code(400).send({ error: 'watch: watching is not configured on this daemon' });
      }
      const problem = registry.validateSettingsPatch((patch as { watch?: unknown }).watch);
      if (problem !== null) return reply.code(400).send({ error: problem });
      // The merge runs INSIDE the settings write (crew#1591), against the stored `watch` it
      // replaces — merging over an earlier read would let two people's switches revert each other.
      const watchPatch = (patch as { watch: import('wicked-crew-api-types').WatchSettings }).watch;
      const at = Date.now();
      watchNext = (current) => registry.mergeSettings(current.watch, watchPatch, actor.id, at);
    }
    // Only known engine keys and validated `studio.*` keys are persisted. A key that is
    // NEITHER is dropped, not refused: request bodies are forward-additive too (DES-STUDIO-001
    // §5.1), so an older daemon meeting a newer client's engine key must not fail the whole
    // patch and take the caller's other keys down with it. The cost is that a typo goes
    // unnoticed on the wire — so the dropped keys are NAMED in the audit entry below.
    const allowed: (keyof import('../core/types.js').CrewSystemSettings)[] = [
      'graphNodeLimit',
      'worker_config_root',
      'workerStallMinutes',
      'workerStallEscalateMinutes',
      'workerStallEscalateAction',
      'workerStallMaxEscalations',
      'workerSilentTurnMinutes',
      'deliverDefault',
      'qeAcceptance',
      'powerModeDefault',
      'standInReview',
      'newWorkSeats',
      'onboardingAutoCapture',
      'deliverIdentityLogin',
      'deliverAuthorNoreply',
      'deliverIdentityByRepo',
      'forgeHosts',
      'baseSkillRef',
      'baseSkillPolicy',
      'councilSize',
      'councilSpawnStaggerMs',
      ...ADVANCED_ENV_KEYS,
      // J6 M1: `requirementsGraph` (the minimum and the page knobs) is no longer a setting: a patch naming it is
      // dropped like any unknown key. The answer is `{ settings }` only; the audit record lists it as ignored.
    ];
    const safe: Partial<import('../core/types.js').CrewSystemSettings> = {};
    for (const key of allowed) {
      // `Object.hasOwn`, NOT `key in patch` (Copilot on #324): `in` walks the prototype chain, so
      // a body whose prototype carries an engine key would be persisted from a value the caller
      // never sent. Not reachable through the default JSON parser — `JSON.parse` yields a plain
      // object and Fastify refuses `__proto__` — but this route already accepts custom
      // content-type parsers, which can produce non-plain objects. Own properties only, and the
      // same spelling the `ignored` filter below uses, so the two can never disagree about what
      // "present" means.
      // An Advanced setting's `null` clears it (crew#2013): kept as undefined, so the write drops the key.
      if (Object.hasOwn(patch, key)) (safe as Record<string, unknown>)[key] = patch[key] === null && isAdvancedEnvKey(key) ? undefined : patch[key];
    }
    for (const key of studioKeys) {
      (safe as Record<string, unknown>)[key] = (patch as Record<string, unknown>)[key];
    }
    // `Object.hasOwn`, NOT `k in safe`: `in` walks the prototype chain, so a dropped key named
    // `toString` / `valueOf` / `constructor` would test as "kept" and vanish from `ignored` —
    // the exact silent drop this route exists to end.
    // `watch` is merged inside the write (crew#1591), so it is persisted without sitting in `safe`.
    const changed = watchNext === undefined ? Object.keys(safe) : [...Object.keys(safe), 'watch'];
    const ignored = Object.keys(patch).filter((k) => !Object.hasOwn(safe, k) && !(k === 'watch' && watchNext !== undefined));
    const derive = watchNext;
    // standInConsent (wicked-core#1930 F6) is the daemon's, never a body's (not in `allowed`): the person who turns
    // standInReview to 'always' is its author, read against the STORED value inside the write queue. Saving 'always'
    // again keeps the author who turned it on (a client that re-sends every key must not re-sign it); 'ask' clears it.
    const consentWho = `${actorOf(req).id} (${actorOf(req).kind})`;
    const consentAt = Date.now();
    const consent = !Object.hasOwn(safe, 'standInReview')
      ? undefined
      : (current: import('../core/types.js').CrewSystemSettings): Partial<import('../core/types.js').CrewSystemSettings> =>
        safe.standInReview !== 'always'
          ? { standInConsent: undefined }
          : current.standInReview === 'always' && current.standInConsent !== undefined
            ? {}
            : { standInConsent: settingConsent(consentWho, consentAt) };
    const settings = derive === undefined && consent === undefined
      ? await adapter.updateSettings(safe)
      : await adapter.updateSettings(safe, (current) => ({
        ...(derive !== undefined ? { watch: derive(current) } : {}),
        ...(consent !== undefined ? consent(current) : {}),
      }));
    if (watchNext !== undefined) runtime.watchRegistry?.()?.applySettings(settings.watch);
    // Re-apply the worker-config root to this process's env (seat sign-in). The engine reads
    // WICKED_WORKER_HOME per worker spawn — never cached — so this alone makes the change live
    // at the next spawn: no daemon restart, no engine restart.
    applyWorkerConfigRoot(settings.worker_config_root);
    // …and the Advanced settings, council size and stagger included (crew#2013, wicked-core#888): each
    // read where it is used, so this alone makes a change live from the next spawn, turn or check.
    applyEnvSettings(settings);
    // Re-judge and re-export the BASE skill (crew#554) — the engine reads WICKED_BASE_SKILL_REF at
    // intake, per launch, so this alone makes a changed name or policy live at the next launch.
    // Only when the patch named either key: an unrelated settings write must not re-log the seam.
    if (Object.hasOwn(safe, 'baseSkillRef') || Object.hasOwn(safe, 'baseSkillPolicy')) {
      runtime.skills?.configureBaseSkill(settings);
    }
    // (No skills re-apply: the skills root is not a setting — skills/runtime.ts, codex round 5.)
    // `changed` names every persisted key, engine and `studio.*` alike; `ignored` (present only
    // when there is one) is where a dropped unknown key stops being invisible.
    audit.record('settings.updated', actorOf(req), {
      detail: {
        changed,
        ...(ignored.length > 0 ? { ignored } : {}),
        // Which watchers were switched or re-thresholded (health reads the stamps; this is the trail).
        ...(watchNext !== undefined ? { watch: (patch as { watch: unknown }).watch } : {}),
      },
    });
    return { settings };
  });

  // ── Memory proposal queue (DES-MEM-FACETED-001 §5.0) ─────────────────────────
  // The estate proposal queue over HTTP, so a studio operator can review the learnings workers
  // propose and approve/reject them. The queue tools live ONLY on the estate MCP (JSON-RPC over
  // stdio, estate #162), reached through `proposalTool` — a spawn-per-call `wicked-estate-mcp`
  // client, NON-`--readonly` (this is the OPERATOR surface: it lists AND mutates), with
  // WICKED_MEMORY_DB pinned to the operator global store. A queue/estate failure is an UPSTREAM
  // fault (502), kept distinct from a client mistake (400: a bad `state`/`id`, or estate's own
  // -32602 invalid-params) — the FINDING-031 posture that a malformed filter is refused, never
  // silently honored as a different request.
  const estateUpstreamError = (reply: FastifyReply, err: unknown): FastifyReply => {
    if (err instanceof EstateMcpError && err.code === -32602) {
      return reply.code(400).send({ error: err.message });
    }
    // A spawn that failed with ENOENT (the OS code, not text in the message) means estate is not
    // installed; every other error — EACCES on a path that names ENOENT included — keeps its own message.
    if (err instanceof EstateMcpError && err.spawnCode === 'ENOENT') {
      return reply.code(502).send({ error: `wicked-estate is not installed: ${ESTATE_INSTALL_HINT}` });
    }
    return reply.code(502).send({ error: message(err) });
  };

  // GET /proposals?kind_type=&state= → proposal.list → { proposals: Proposal[] }.
  app.get(
    `${V}/proposals`,
    { config: { manifest: { responseType: 'ListProposalsResponse', statusCodes: [200, 400, 502] } } },
    async (req, reply) => {
    const q = req.query as { kind_type?: string | string[]; state?: string | string[] };
    const rawOf = (v: string | string[] | undefined): string | undefined =>
      Array.isArray(v) ? v[0] : v;
    const rawKind = rawOf(q.kind_type);
    const rawState = rawOf(q.state);
    // Fail-loud: a PRESENT-but-blank param (`?state=` / `?state=%20`) is a client error, NOT a
    // silent "no filter" — else a client accidentally issues a broader query than intended.
    if (rawKind !== undefined && rawKind.trim() === '') {
      return reply.code(400).send({ error: '`kind_type` must not be empty' });
    }
    if (rawState !== undefined && !['pending', 'approved', 'rejected'].includes(rawState.trim())) {
      return reply.code(400).send({ error: '`state` must be one of pending|approved|rejected' });
    }
    const kindType = rawKind?.trim() || undefined;
    const state = rawState?.trim() || undefined;
    const args: Record<string, unknown> = {};
    if (kindType !== undefined) args.kind_type = kindType;
    if (state !== undefined) args.state = state;
    let listed: ListProposalsResponse;
    try {
      listed = (await estateTool('proposal.list', args)) as ListProposalsResponse;
    } catch (err) {
      return estateUpstreamError(reply, err);
    }
    // crew#1261: a rejected row says who rejected it and why, when crew made that decision.
    const decided = await proposalDecisions.decisions();
    if (decided.size === 0 || !Array.isArray(listed?.proposals)) return listed;
    return {
      ...listed,
      proposals: listed.proposals.map((p) => {
        const decision = p.state === 'rejected' ? decided.get(p.id) : undefined;
        return decision !== undefined ? { ...p, decision } : p;
      }),
    } satisfies ListProposalsResponse;
  });

  // POST /proposals {content, project?, repo?, tier?, source?} → proposal.submit → 201 { id } (api-types 0.54.0;
  // tier and repo 0.228.0, studio#1095). A skin files ONE memory into the same review queue — studio's "takes" (the
  // person picks one of two candidate outputs, and the pick becomes "prefers takes like X") and the Memory page's
  // add — learned only once they accept it here. The kind (`memory`) and `capture: "preference"` marker are the
  // daemon's; a caller cannot file a policy through this door (the schema is strict). The tier is the person's
  // choice of three (a fact by default); `project` and `repo` become those facets, so it is recalled there only.
  // `repo` is a registered repository's id (a run's `repo_ref`, which recall matches): one no registry row carries is
  // a 400 `repo_unknown`, since a memory on it would never be recalled; a registry that cannot be read is a 503.
  app.post(
    `${V}/proposals`,
    {
      config: {
        manifest: { requestType: 'FileProposalBody', responseType: 'FileProposalResponse', statusCodes: [201, 400, 502, 503] },
      },
    },
    async (req, reply) => {
      const parsed = FileProposalSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid proposal body'));
      }
      const { content, project, repo, tier, source } = parsed.data;
      if (repo !== undefined) {
        let known: boolean;
        try {
          known = (await adapter.listRepos()).some((r) => r.id === repo);
        } catch (err) {
          return reply.code(503).send({ error: `the repository list could not be read (${err instanceof Error ? err.message : String(err)}); nothing was filed, try again` });
        }
        if (!known) {
          return reply.code(400).send({ error: `no registered repository has the id '${repo}', so a memory on it would never be recalled; pick one from GET /repos`, code: 'repo_unknown' });
        }
      }
      const payload: Record<string, unknown> = { content, tier: tier ?? 'semantic', capture: 'preference' };
      if (source !== undefined) payload.source = source;
      let submitted: { id?: unknown };
      try {
        submitted = (await estateTool('proposal.submit', {
          kind_type: 'memory',
          payload,
          facets: { ...(project !== undefined ? { project } : {}), ...(repo !== undefined ? { repo } : {}) },
        })) as { id?: unknown };
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
      if (typeof submitted?.id !== 'string' || submitted.id === '') {
        return reply.code(502).send({ error: 'proposal.submit returned no id' });
      }
      return reply.code(201).send({ id: submitted.id });
    },
  );

  // A data shape (`knowledge` proposal) is reviewed by a human: an agent-kind actor, whatever its trust, is refused.
  // Only a non-human's decision costs the extra queue read.
  const knowledgeReviewRefused = async (req: FastifyRequest, id: string): Promise<boolean> => {
    if (actorOf(req).kind === 'human') return false;
    const pending = (await estateTool('proposal.list', { kind_type: 'knowledge', state: 'pending' })) as ListProposalsResponse;
    return pending.proposals.some((p) => p.id === id);
  };
  const KNOWLEDGE_REVIEW_HUMAN_ONLY = (actor: ReturnType<typeof actorOf>) => ({
    error: `a data shape is approved or declined by a person; you are ${actor.kind}/${actor.trust}`,
    code: 'knowledge_review_human_only',
  });

  // POST /proposals/:id/approve → proposal.approve →
  //   { outcome:'promoted', active_id }              — a MEMORY proposal, now an active memory (complete);
  //   { outcome:'handed_off', payload, landing }     — a POLICY proposal, LANDED here as a steering rule.
  //
  // The policy→steering landing (DES-MEM-FACETED-001 §5.2): estate performs NO rules-write (the
  // AW-11 invariant) — CREW is the one governed rules-write path. The route reads the pending row
  // (its `kind_type` carries the `policy:<steering_type>`), shapes a `ConformanceRule` from it,
  // upserts it via the single-writer actor, and only THEN asks estate to mark the proposal
  // approved. A landing failure is reported LOUD in-band as `landing.outcome:"failed"` (never a
  // 500, never the silent no-op crew#388 exists to end) and leaves the proposal PENDING, so it can
  // be approved again; an approve estate refuses after the rule landed retires the rule. A MEMORY
  // proposal is passed straight to estate's approve.
  app.post(
    `${V}/proposals/:id/approve`,
    {
      config: {
        manifest: {
          requestType: 'ApproveProposalBody',
          responseType: 'ApproveProposalResponse',
          // 404: an accept-with-edit naming no pending proposal; 409: one already in flight for it.
          statusCodes: [200, 400, 403, 404, 409, 502],
        },
      },
    },
    async (req, reply) => {
    // Normalize ONCE and use the trimmed value throughout — an id like `%20pol1%20`
    // decodes to a padded, non-empty string that would otherwise ride upstream as-is
    // and into `proposal:<id>` derivations.
    const id = (req.params as { id: string }).id.trim();
    if (id === '') {
      return reply.code(400).send({ error: '`id` is required' });
    }
    // DES-KNOWLEDGE-DATA-001 §10.1: a data shape becomes knowledge only when a PERSON approves it.
    try {
      if (await knowledgeReviewRefused(req, id)) return reply.code(403).send(KNOWLEDGE_REVIEW_HUMAN_ONLY(actorOf(req)));
    } catch (err) {
      return estateUpstreamError(reply, err);
    }
    const refused = proposalApproveRefused(actorOf(req));
    if (refused !== null) return reply.code(403).send(refused);
    // An accept WITH an edit (capture review, api-types 0.49.0): the edited copy replaces the
    // original in the same queue — see `approveEdited`. No body / `{}` is the plain approve below.
    const edit = ApproveEditSchema.safeParse(req.body ?? {});
    if (!edit.success) {
      return reply.code(400).send(invalidBody(edit.error, 'Invalid approve body'));
    }
    // A POLICY proposal accepted with a `reach` (no content) is not a copy: crew lands the rule
    // itself, so the person's reach rides into the landing below (the policy landing reads it).
    let policyReach: PolicyReach | undefined;
    // The pending read the accept-with-edit makes anyway, done once and shared with it.
    let editTool = estateTool;
    if (edit.data.content === undefined && edit.data.reach !== undefined) {
      let listed: ListProposalsResponse;
      try {
        listed = (await estateTool('proposal.list', { state: 'pending' })) as ListProposalsResponse;
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
      let reused = false;
      editTool = async (tool, args) => {
        if (!reused && tool === 'proposal.list' && args['state'] === 'pending') {
          reused = true;
          return listed;
        }
        return estateTool(tool, args);
      };
      const kind = listed.proposals.find((p) => p.id === id)?.kind_type;
      if (typeof kind === 'string' && kind.startsWith('policy:')) {
        if (edit.data.reach === 'pattern') {
          return reply.code(400).send({ error: 'a rule\'s reach is "project" (its project) or "operator" (every project)' });
        }
        policyReach = edit.data.reach;
      }
    }
    if (policyReach === undefined && (edit.data.content !== undefined || edit.data.reach !== undefined)) {
      try {
        const done = await approveEdited(editTool, id, edit.data, (runId) => projects.index.projectOf(runId),
          // crew#1261: the original replaced by the copy, or a copy withdrawn, is crew's decision on the person's behalf.
          (pid, reason, copy) => recordProposalDecision(audit, actorOf(req), pid, reason, copy));
        return reply.code(done.status).send(done.body);
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
    }
    if (editInFlight(id)) {
      return reply.code(409).send({ error: `proposal ${id} is already being accepted` });
    }
    // Read the pending row FIRST: a POLICY proposal is landed before estate marks it approved, so
    // a landing that fails leaves it pending and re-approvable (one decision from the operator's
    // view: approved WITH its rule, or still pending). The row also carries the `kind_type`
    // (`policy:<steering_type>`), facets and provenance the approve response does not echo.
    let row: ProposalRow | undefined;
    try {
      const pending = (await estateTool('proposal.list', { state: 'pending' })) as ListProposalsResponse;
      row = pending.proposals.find((p) => p.id === id) as ProposalRow | undefined;
    } catch (err) {
      return estateUpstreamError(reply, err);
    }
    // crew#1546: an edited learning's replacement whose learning is gone is stale: refused and rejected, never approved,
    // so no crash window can bring retired words back (accept-with-edit checks the same in `approveEdited`).
    try {
      const stale =
        row?.kind_type === 'memory'
          ? await refuseStaleReplacement(estateTool, id, row.payload, (pid) => recordProposalDecision(audit, actorOf(req), pid, 'stale'))
          : null;
      if (stale !== null) return reply.code(409).send({ error: stale, code: 'stale_replacement' });
    } catch (err) {
      return reply.code(502).send({ error: `checking whether proposal ${id} is a stale replacement failed (${message(err)}); nothing was approved` });
    }
    // DC-S4a: a proposal THIS ledger filed for a decision lands through `remember()` — the one
    // landing path, with the human check inside it (§4.5). A payload naming an id the ledger does
    // not know is an ordinary policy proposal (no ORIGIN claim) and takes the path below.
    let decisionId = decisions?.deps.ledger.decisionForProposal(id) ?? null;
    if (decisions !== null && decisionId === null) {
      // The ledger links a proposal to its decision only once the `offered` outcome is written; a
      // proposal crew filed but has not linked yet (the publish window, or a crash in it) names a
      // decision this ledger HOLDS — it must still land through `remember()` (codex on DC-S4a).
      const named = (row?.payload as { decision?: { id?: unknown } } | undefined)?.decision?.id;
      if (typeof named === 'string' && decisions.deps.ledger.record(named) !== null) decisionId = named;
    }
    if (decisions !== null && decisionId !== null) {
      try {
        const landed = await decisions.remember(decisionId, actorOf(req), {
          how: 'needs-you',
          ...(policyReach !== undefined ? { edits: { scope: policyReach === 'operator' ? 'everywhere' : 'project' } } : {}),
        });
        const view = decisions.deps.ledger.view(decisionId);
        const landing: PolicyLandingResult = {
          outcome: 'landed',
          ruleId: landed.rule_id,
          ...(view !== null ? { steering_type: view.edits?.steering_type ?? view.derived.steering_type } : {}),
          reach: landed.project !== undefined ? 'project' : 'operator',
          ...(landed.project !== undefined ? { project: landed.project } : {}),
        };
        return {
          outcome: 'handed_off',
          payload: { rule: view?.edits?.statement ?? view?.derived.statement ?? '', severity: 'warn', capture: 'decision', decision: { id: decisionId } },
          landing,
        } satisfies ApproveProposalResponse;
      } catch (err) {
        if (err instanceof DecisionError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    }
    // Not a pending POLICY proposal (a memory, a knowledge row, or an id that is not pending, which
    // estate refuses in its own words): estate decides it — pass through verbatim.
    if (row === undefined || typeof row.kind_type !== 'string' || !row.kind_type.startsWith('policy:')) {
      let approved: ApproveProposalResponse;
      try {
        approved = (await estateTool('proposal.approve', { id })) as ApproveProposalResponse;
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
      if (approved.outcome === 'handed_off') {
        // Estate handed off a policy this route did not see pending (a row filed between the list
        // and the approve): it is approved with no rule. Say so; never a silent drop.
        const error =
          `estate approved policy proposal ${id} before crew could land its rule; land it by hand via ` +
          `POST ${V}/governance/rules`;
        audit.record('governance.steering.landing_failed', actorOf(req), { detail: { proposalId: id, error } });
        return { outcome: 'handed_off', payload: approved.payload, landing: { outcome: 'failed', error } };
      }
      return approved;
    }
    // POLICY proposal — land the rule, THEN approve it in estate.
    const policyRow = { ...row, kind_type: row.kind_type };
    const landFailed = (error: string): ApproveProposalResponse => {
      audit.record('governance.steering.landing_failed', actorOf(req), {
        detail: { proposalId: id, error },
      });
      // Nothing was approved: the proposal is still pending, so the operator can approve it again.
      return {
        outcome: 'handed_off',
        payload: policyRow.payload,
        landing: { outcome: 'failed', error: `${error} (the proposal is still pending)` },
      };
    };
    // A pre-steering engine would SILENTLY DROP `steering_type` and the other steering fields
    // (ConformanceRule has no deny_unknown_fields), persisting a rule that enforces differently than
    // authored — the same guard POST /governance/rules applies. Fail loud, persist nothing.
    if (!adapter.steeringSupported()) {
      return landFailed(
        `${new SteeringUnsupportedError('Landing an approved policy proposal').message} — the ` +
          `installed engine would silently drop the rule's steering fields; upgrade wicked-core-ts (>= 0.7.5)`,
      );
    }
    // A proposal's `project` facet resolves to a known project (crew#1774); one that names none keeps the project of
    // the run that filed it.
    const runId = policyRow.provenance?.['run_id'];
    const runProject = typeof runId === 'string' && runId !== '' ? projects.index.projectOf(runId) : undefined;
    let knownProjects: Awaited<ReturnType<typeof adapter.projectList>>;
    try {
      knownProjects = await adapter.projectList();
    } catch (err) {
      return landFailed(`the projects could not be read to resolve the rule's project (${message(err)})`);
    }
    const built = policyProposalToRule(
      id,
      policyRow.kind_type,
      policyRow.payload,
      isStringRecord(policyRow.facets) ? policyRow.facets : undefined,
      { ...(runProject !== undefined ? { runProject } : {}), ...(policyReach !== undefined ? { reach: policyReach } : {}), projects: knownProjects },
    );
    if ('error' in built) {
      return landFailed(built.error);
    }
    // THE landing (probe, upsert, read-back, audit) — shared with the decision landing (DC-S4a).
    const landing = await landPolicyRule({ adapter, audit, onRetired: (rule) => announceShared({ type: 'sharedChanged', kind: 'rule', id: rule }) }, built, actorOf(req), {
      via: 'proposal-approve',
      proposalId: id,
    });
    if (landing.outcome === 'failed') return landFailed(landing.error ?? 'the landing failed');
    // The rule is in the store: now mark the proposal approved. An approve estate does not confirm
    // is an upstream error and nothing is undone — estate may have committed it, and a concurrent
    // approve may share the rule. The proposal is then pending with its rule live (the same state a
    // crash here leaves): approving again re-lands the same rule id and finishes; rejecting it
    // retires the rule (see the reject route).
    let approved: ApproveProposalResponse;
    try {
      approved = (await estateTool('proposal.approve', { id })) as ApproveProposalResponse;
    } catch (err) {
      audit.record('governance.steering.landing_failed', actorOf(req), {
        detail: { proposalId: id, ruleId: built.rule.id, error: `rule landed; estate did not confirm the approval: ${message(err)}` },
      });
      return estateUpstreamError(reply, err);
    }
    return { outcome: 'handed_off', payload: approved.outcome === 'handed_off' ? approved.payload : policyRow.payload, landing };
  });

  // POST /proposals/:id/reject → proposal.reject → { ok: true }.
  app.post(
    `${V}/proposals/:id/reject`,
    // 409: an accept-with-edit of this proposal is in flight (api/capture.ts).
    { config: { manifest: { responseType: 'RejectProposalResponse', statusCodes: [200, 400, 403, 409, 502] } } },
    async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id.trim() === '') {
      return reply.code(400).send({ error: '`id` is required' });
    }
    if (editInFlight(id.trim())) {
      return reply.code(409).send({ error: `proposal ${id.trim()} is being accepted` });
    }
    // DES-KNOWLEDGE-DATA-001 §10.1: a data shape is declined by a person, as it is approved by one.
    try {
      if (await knowledgeReviewRefused(req, id.trim())) return reply.code(403).send(KNOWLEDGE_REVIEW_HUMAN_ONLY(actorOf(req)));
    } catch (err) {
      return estateUpstreamError(reply, err);
    }
    // DC-S4a B12: rejecting a decision's proposal dismisses the decision too (one object, two places).
    const rejectedDecision = decisions?.deps.ledger.decisionForProposal(id.trim()) ?? null;
    if (decisions !== null && rejectedDecision !== null) {
      try {
        await decisions.dismiss(rejectedDecision, actorOf(req), 'not-a-rule');
        return { ok: true } satisfies RejectProposalResponse;
      } catch (err) {
        if (err instanceof DecisionError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    }
    let rejected: RejectProposalResponse;
    try {
      // A decision's entry not linked to it yet: said the way the decision's own entries are, never to the whole team.
      const own = decisions === null ? null : await decisions.unlinkedDecisionOf(id.trim());
      rejected = (await (own === null ? estateTool : plainEstateTool)('proposal.reject', { id })) as RejectProposalResponse;
      if (own !== null) decisions?.queueChanged(own);
    } catch (err) {
      return estateUpstreamError(reply, err);
    }
    // crew#1261: turned down by this caller (a person's rejection when it is a person).
    recordProposalDecision(audit, actorOf(req), id.trim(), 'rejected');
    // A policy proposal's rule lands before its approval, so a still-pending proposal may already
    // have a live rule (a crash or an unconfirmed approve in between): rejecting it withdraws it.
    const withdrawn = await withdrawLandedRule(adapter, id.trim(), (rule) => announceShared({ type: 'sharedChanged', kind: 'rule', id: rule }));
    if (withdrawn !== null) return reply.code(502).send({ error: withdrawn });
    return rejected;
  });

  // ── Memory management (governed-knowledge surface, DES-MEM-FACETED-001) ───────
  // Browse + retire the EXISTING operator memory store — the studio counterpart to /proposals:
  // proposals DECIDE learnings not yet stored; these MANAGE what already is. The estate memory
  // tools live ONLY on the estate MCP (memory.list / memory.coverage / memory.erase), reached
  // through the SAME `estateTool` seam and `estateUpstreamError` ladder as /proposals — a client
  // mistake (non-integer limit, malformed facets JSON, empty retire scope_prefix, or estate's own
  // -32602 invalid-params) is a 400; an upstream estate/transport fault, or a malformed estate
  // response, is a 502.
  //
  // GRANULARITY, stated honestly (the estate contract, not a convenience wrapper):
  //   • BROWSE lists the COMPLETE in-scope set. `memory.list` (DES-MEM-FACETED-001) returns every
  //     memory under `scope_prefix` ("" / omitted = all), each carrying its facets — NOT
  //     relevance-ranked or facet-intent-filtered. This is why an operator can see faceted memories
  //     at all: `memory.recall` retrieves nothing for an empty query and EXCLUDES faceted memories
  //     under empty intent, so it can never inventory the store. `query`/`facets`/`limit` are then
  //     applied HERE as post-filters over that complete set (see below) — filtering, not retrieval.
  //   • list returns { memory_id, scope, content, tier, facets, created_at }; facets ride through to
  //     MemoryItem.facets, powering the surface's facet filter.
  //   • RETIRE comes in two widths. `POST /memory/retire { scope_prefix }` is SUBTREE-scoped:
  //     `memory.erase {scope_prefix}` hard-deletes EVERY memory whose scope equals or descends from
  //     the prefix, and refuses an empty prefix (a total-wipe guard) — the UI must show the operator
  //     the subtree. `POST /memory/retire-item { memory_id }` (studio#206) SOFT-retires exactly ONE
  //     memory through `memory.retire {id}` (crew#1697, wicked-estate#552): hidden from recall and the
  //     browse, kept with its id, listed by `GET /memory?retired=1`, restored by `POST /memory/unretire`.
  //     `POST /memory/erase-item { memory_id }` deletes one for good (`memory.erase {id}`,
  //     wicked-estate#188), the right-to-erasure path. An estate without the tool refuses the call
  //     without changing anything, and the route answers 501 naming the upgrade — never a fallback.

  // GET /memory?query=&scope_prefix=&facets=<json>&limit= → memory.list + post-filter → { memories }.
  app.get(
    `${V}/memory`,
    { config: { manifest: { responseType: 'ListMemoriesResponse', statusCodes: [200, 400, 501, 502] } } },
    async (req, reply) => {
      const q = req.query as {
        query?: string | string[];
        scope_prefix?: string | string[];
        facets?: string | string[];
        limit?: string | string[];
        since?: string | string[];
        until?: string | string[];
        retired?: string | string[];
      };
      // `scope_prefix` is the ONLY estate-side argument to memory.list (a subtree filter; blank /
      // omitted = every memory). Forward verbatim WHEN PRESENT — a blank value is meaningful
      // (whole-subtree), so it is not dropped.
      const args: Record<string, unknown> = {};
      const scopePrefix = firstQueryValue(q.scope_prefix);
      if (scopePrefix !== undefined) args.scope_prefix = scopePrefix;
      // crew#1697: `retired=1` lists the soft-retired memories (`memory.list {retired: true}`) instead.
      const rawRetired = firstQueryValue(q.retired)?.trim().toLowerCase();
      if (rawRetired !== undefined && !['1', 'true', '0', 'false'].includes(rawRetired)) {
        return reply.code(400).send({ error: '`retired` must be 1, true, 0 or false' });
      }
      const retired = rawRetired === '1' || rawRetired === 'true';
      if (retired) args.retired = true;
      // `facets` narrows the COMPLETE list crew-side (after the estate fetch) to memories carrying
      // every given axis:value (a management filter, NOT a recall intent). Present-but-blank is a
      // client error
      // (fail-loud, never a silent no-filter — FINDING-031); a present value must parse to a JSON
      // object of string values.
      let facetFilter: Record<string, string> | undefined;
      const rawFacets = firstQueryValue(q.facets);
      if (rawFacets !== undefined) {
        if (rawFacets.trim() === '') {
          return reply.code(400).send({ error: '`facets` must not be empty' });
        }
        let parsedFacets: unknown;
        try {
          parsedFacets = JSON.parse(rawFacets);
        } catch {
          return reply.code(400).send({ error: '`facets` must be a JSON object of axis:value strings' });
        }
        if (!isStringRecord(parsedFacets)) {
          return reply.code(400).send({ error: '`facets` must be a JSON object of axis:value strings' });
        }
        facetFilter = parsedFacets;
      }
      // `limit` caps the returned ROW count over the complete set (memory.list has no cap of its
      // own). Omitted/blank ⇒ every matching memory; a present value must be a positive integer.
      // NOTE: a management browse deliberately fetches the COMPLETE in-scope set before filtering —
      // the operator memory store is operator-scale, and the studio surface filters that set
      // client-side, so a server-side cap would hide memories from the filter. Server-side paging
      // for a store large enough to need it is a future enhancement, not this surface's contract.
      const rawLimit = firstQueryValue(q.limit);
      let limit: number | undefined;
      if (rawLimit !== undefined && rawLimit.trim() !== '') {
        const n = Number(rawLimit);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
          return reply.code(400).send({ error: '`limit` must be a positive integer' });
        }
        limit = n;
      }
      // `since`/`until` (unix SECONDS, inclusive) date-bound the complete set crew-side by each
      // memory's `created_at`. A present-but-non-integer bound is a 400 (fail-loud, never a silent
      // no-filter); a memory with no `created_at` is excluded once either bound is set (see
      // withinDateRange). Applied BEFORE the row cap, so `limit` cuts the dated set.
      const since = parseUnixSecondsParam(firstQueryValue(q.since));
      if (since === 'invalid') {
        return reply.code(400).send({ error: '`since` must be a non-negative integer (unix seconds)' });
      }
      const until = parseUnixSecondsParam(firstQueryValue(q.until));
      if (until === 'invalid') {
        return reply.code(400).send({ error: '`until` must be a non-negative integer (unix seconds)' });
      }
      // `query`, when present, is a case-insensitive CONTENT substring filter over the complete set
      // — a management search that finds faceted memories too (unlike relevance recall).
      const query = (firstQueryValue(q.query) ?? '').trim().toLowerCase();
      try {
        // A disconnected team store can block Estate before initialize. Fail
        // the browse promptly without switching stores or shortening a large read.
        const raw = classifyEstateStore(resolveMemoryDbPath()).postgres
          ? await estateTool('memory.list', args, { startupTimeoutMs: 5000 })
          : await estateTool('memory.list', args);
        const items =
          typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['items'] : undefined;
        if (!Array.isArray(items)) {
          throw new EstateMcpError('memory.list returned an unexpected shape');
        }
        let memories = items.map(shapeMemoryItem);
        // An estate before wicked-estate#552 ignores `retired` and lists the LIVE memories: a row without
        // `retired_at` in a retired list is that, never shown as retired.
        if (retired && memories.some((m) => m.retired_at === undefined)) {
          return reply.code(501).send({
            error: 'this wicked-estate cannot list retired memories (it needs wicked-estate#552); upgrade wicked-estate-mcp',
            code: 'estate_upgrade_required',
          });
        }
        if (query !== '') memories = memories.filter((m) => m.content.toLowerCase().includes(query));
        if (facetFilter !== undefined) {
          const pairs = Object.entries(facetFilter);
          memories = memories.filter((m) => pairs.every(([k, v]) => m.facets[k] === v));
        }
        if (since !== undefined || until !== undefined) {
          memories = memories.filter((m) => withinDateRange(m.created_at, since, until));
        }
        if (limit !== undefined) memories = memories.slice(0, limit);
        // crew#740: the store the list came from (path, source, the isolation notice when it applies).
        const body: ListMemoriesResponse = { memories, store: memoryStoreInfo() };
        return body;
      } catch (err) {
        if (err instanceof EstateStartupTimeout) {
          return reply.code(502).send({ error: 'Shared memory took too long to connect. Check the PostgreSQL connection and try again.' });
        }
        if (retired && estateLacksTool(err)) {
          return reply.code(501).send(estateUpgrade('cannot list retired memories', '#552', 'nothing was changed'));
        }
        return estateUpstreamError(reply, err);
      }
    },
  );

  // GET /memory/coverage?scope_prefix= → memory.coverage → { total, by_tier, by_kind }.
  app.get(
    `${V}/memory/coverage`,
    { config: { manifest: { responseType: 'MemoryCoverageResponse', statusCodes: [200, 400, 502] } } },
    async (req, reply) => {
      const q = req.query as { scope_prefix?: string | string[] };
      const scopePrefix = firstQueryValue(q.scope_prefix);
      const args: Record<string, unknown> = {};
      if (scopePrefix !== undefined) args.scope_prefix = scopePrefix;
      try {
        return shapeMemoryCoverage(await estateTool('memory.coverage', args));
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
    },
  );

  // POST /memory/retire { scope_prefix } → memory.erase → { erased }. SUBTREE-scoped (the per-item
  // delete is /memory/retire-item below); an empty scope_prefix is refused at the route (a 400
  // BEFORE any spawn) — the same total-wipe guard estate enforces with -32602.
  app.post(
    `${V}/memory/retire`,
    {
      config: {
        manifest: {
          requestType: 'RetireMemoryBody',
          responseType: 'RetireMemoryResponse',
          statusCodes: [200, 400, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = RetireMemorySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid retire request'));
      }
      const scopePrefix = parsed.data.scope_prefix.trim();
      if (scopePrefix === '') {
        return reply.code(400).send({
          error:
            '`scope_prefix` must not be empty — this retire is subtree-scoped and refuses a total wipe (one memory: POST /memory/retire-item)',
        });
      }
      try {
        const raw = await estateTool('memory.erase', { scope_prefix: scopePrefix });
        const deleted =
          typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['deleted_count'] : undefined;
        if (typeof deleted !== 'number') {
          throw new EstateMcpError('memory.erase returned an unexpected shape');
        }
        const body: RetireMemoryResponse = { erased: deleted };
        return body;
      } catch (err) {
        return estateUpstreamError(reply, err);
      }
    },
  );

  // POST /memory/retire-item { memory_id } → memory.retire { id } → { retired: 1 } (studio#206; soft since
  // crew#1697). Hides exactly ONE memory, kept with its id: the id is the only target sent, so no reading of it can
  // widen to a subtree. 404 when estate holds no live memory with that id (it retired 0). 501 when the estate
  // predates soft retire (wicked-estate#552): it refuses the unknown tool, changing nothing — never an erase instead.
  app.post(
    `${V}/memory/retire-item`,
    {
      config: {
        manifest: {
          requestType: 'RetireMemoryItemBody',
          responseType: 'RetireMemoryItemResponse',
          statusCodes: [200, 400, 404, 501, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = RetireMemoryItemSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid retire request'));
      }
      const memoryId = parsed.data.memory_id.trim();
      if (memoryId === '') return reply.code(400).send({ error: '`memory_id` must not be empty' });
      // An edit in flight ends by erasing the memory it replaces (retired or not), so a retire that slipped in
      // between would be erased for good: the two take turns on one memory (codex review).
      if (memoryEditsInFlight.has(memoryId)) {
        return reply.code(409).send({ error: `memory ${memoryId} is being edited; retire it once the edit is done` });
      }
      memoryEditsInFlight.add(memoryId);
      try {
        const count = oneMemoryCount(await estateTool('memory.retire', { id: memoryId }), 'memory.retire', 'retired_count');
        if (count === 0) return reply.code(404).send({ error: `no live memory ${memoryId}` });
        const body: RetireMemoryItemResponse = { retired: 1 };
        return body;
      } catch (err) {
        if (estateLacksTool(err)) return reply.code(501).send(estateUpgrade('cannot retire a memory and restore it later', '#552', 'nothing was changed'));
        return estateUpstreamError(reply, err);
      } finally {
        memoryEditsInFlight.delete(memoryId);
      }
    },
  );

  // POST /memory/unretire { memory_id } → memory.unretire { id } → { restored: 1 } (crew#1697). Restores ONE
  // retired memory with the same id. 404 when no retired memory has that id; 501 on an estate before #552.
  app.post(
    `${V}/memory/unretire`,
    {
      config: {
        manifest: {
          requestType: 'UnretireMemoryBody',
          responseType: 'UnretireMemoryResponse',
          statusCodes: [200, 400, 404, 501, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = RetireMemoryItemSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid restore request'));
      }
      const memoryId = parsed.data.memory_id.trim();
      if (memoryId === '') return reply.code(400).send({ error: '`memory_id` must not be empty' });
      try {
        const count = oneMemoryCount(await estateTool('memory.unretire', { id: memoryId }), 'memory.unretire', 'restored_count');
        if (count === 0) return reply.code(404).send({ error: `no retired memory ${memoryId}` });
        const body: UnretireMemoryResponse = { restored: 1 };
        return body;
      } catch (err) {
        if (estateLacksTool(err)) return reply.code(501).send(estateUpgrade('cannot restore a retired memory', '#552', 'nothing was changed'));
        return estateUpstreamError(reply, err);
      }
    },
  );

  // POST /memory/erase-item { memory_id } → memory.erase { id } → { erased: 1 } (crew#1697; the hard delete
  // `retire-item` was before it went soft). Deletes ONE memory for good, live or retired. 404 when estate holds no
  // memory with that id; 501 when the estate predates wicked-estate#188 (it refuses an id-only erase, deleting nothing).
  app.post(
    `${V}/memory/erase-item`,
    {
      config: {
        manifest: {
          requestType: 'EraseMemoryItemBody',
          responseType: 'RetireMemoryResponse',
          statusCodes: [200, 400, 404, 501, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = RetireMemoryItemSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid erase request'));
      }
      const memoryId = parsed.data.memory_id.trim();
      if (memoryId === '') return reply.code(400).send({ error: '`memory_id` must not be empty' });
      try {
        const count = oneMemoryCount(await estateTool('memory.erase', { id: memoryId }), 'memory.erase', 'deleted_count');
        if (count === 0) return reply.code(404).send({ error: `no memory ${memoryId}` });
        const body: RetireMemoryResponse = { erased: 1 };
        return body;
      } catch (err) {
        if (err instanceof EstateMcpError && err.code === -32602 && ESTATE_NO_ERASE_BY_ID.test(err.message)) {
          return reply.code(501).send(estateUpgrade('cannot erase one memory by id', '#188', 'nothing was deleted'));
        }
        return estateUpstreamError(reply, err);
      }
    },
  );

  // POST /knowledge/forget { id | source | scope_prefix, confirm_erase_all? } → knowledge.forget →
  // { forgotten, skipped_live_source } (crew#1697, wicked-estate#553). Hard-deletes document knowledge only. Exactly
  // one target, checked here (400 before any spawn); estate's own -32602 is a 400 too. A live source's structure
  // named by id is refused by estate (409: it is refreshed through its source); an estate before #553 is a 501.
  app.post(
    `${V}/knowledge/forget`,
    {
      config: {
        manifest: {
          requestType: 'ForgetKnowledgeBody',
          responseType: 'ForgetKnowledgeResponse',
          statusCodes: [200, 400, 409, 501, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = ForgetKnowledgeSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid forget request'));
      }
      const { confirm_erase_all: confirm, ...targets } = parsed.data;
      const named = Object.entries(targets).filter(([, v]) => v !== undefined) as Array<[string, string]>;
      if (named.length !== 1) {
        return reply.code(400).send({ error: 'give exactly one of `id`, `source` or `scope_prefix`' });
      }
      const [field, value] = named[0]!;
      if (value.trim() === '' && !(field === 'scope_prefix' && value === '' && confirm === true)) {
        return reply.code(400).send({ error: `\`${field}\` must not be empty (forgetting everything is \`scope_prefix: ""\` with \`confirm_erase_all: true\`)` });
      }
      try {
        const raw = await estateTool('knowledge.forget', { [field]: value, ...(confirm !== undefined ? { confirm_erase_all: confirm } : {}) });
        const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
        if (typeof r['forgotten'] !== 'number' || typeof r['skipped_live_source'] !== 'number') {
          throw new EstateMcpError('knowledge.forget returned an unexpected shape');
        }
        const body: ForgetKnowledgeResponse = { forgotten: r['forgotten'], skipped_live_source: r['skipped_live_source'] };
        return body;
      } catch (err) {
        if (estateLacksTool(err)) return reply.code(501).send(estateUpgrade('cannot forget knowledge', '#553', 'nothing was deleted'));
        if (err instanceof EstateMcpError && ESTATE_FORGET_REFUSED.test(err.message)) {
          return reply.code(409).send({ error: err.message });
        }
        return estateUpstreamError(reply, err);
      }
    },
  );

  // POST /memory/edit { memory_id, content } → memory.list (find it) → memory.capture (the new words,
  // the old tier/scope/facets) → memory.erase { id: old } → { memory_id: new, retired: old }.
  // estate has no in-place update and no transaction across tools, so an edit is a replacement made in
  // steps. Erase-by-id is probed BEFORE anything is written (an id no memory has, so nothing is deleted):
  // an estate without it answers 501 with nothing changed. After a write, any step that does not answer
  // as expected is reconciled by re-reading the store, never assumed: a replacement that landed is a
  // 200; a new copy beside a surviving old memory is taken back out (and checked); whatever remains is
  // named in the 502.
  app.post(
    `${V}/memory/edit`,
    {
      config: {
        manifest: {
          requestType: 'EditMemoryBody',
          responseType: 'EditMemoryResponse',
          statusCodes: [200, 400, 403, 404, 409, 501, 502],
        },
      },
    },
    async (req, reply) => {
      const parsed = EditMemorySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send(invalidBody(parsed.error, 'Invalid edit request'));
      }
      const memoryId = parsed.data.memory_id.trim();
      const content = parsed.data.content.trim();
      if (memoryId === '') return reply.code(400).send({ error: '`memory_id` must not be empty' });
      if (content === '') return reply.code(400).send({ error: '`content` must not be empty' });
      // Rewording an approved memory files AND approves the new words (`reapproveMemory`), so it is a person's as well.
      const refused = memoryId.startsWith(APPROVED_MEMORY_PREFIX) ? proposalApproveRefused(actorOf(req)) : null;
      if (refused !== null) return reply.code(403).send(refused);
      if (memoryEditsInFlight.has(memoryId)) {
        return reply.code(409).send({ error: `memory ${memoryId} is already being edited or retired` });
      }
      memoryEditsInFlight.add(memoryId);
      // Every estate call here is crew's own (no client argument reaches estate unchecked), so an
      // estate refusal is an upstream fault: 502, never the 400 `estateUpstreamError` gives -32602.
      const upstream = (what: string, err: unknown): FastifyReply => reply.code(502).send({ error: `${what}: ${message(err)}` });
      const listAll = async (): Promise<MemoryItem[]> => {
        const raw = await estateTool('memory.list', {});
        const items = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['items'] : undefined;
        if (!Array.isArray(items)) throw new EstateMcpError('memory.list returned an unexpected shape');
        return items.map(shapeMemoryItem);
      };
      const deletedCount = (raw: unknown): unknown =>
        (typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['deleted_count'] : undefined);
      // An approved memory's replacement, filed and approved through the queue. Placement is estate's:
      // root scope for `project` reach, `operator:<user>` for `operator`; any other scope cannot be
      // placed again, so it is refused before anything is written. Whatever the calls answer, the
      // store decides: the new `proposal:<id>` memory must be there at the old scope, or it is taken
      // back out. And the queue is SETTLED in every outcome (codex on crew#1546): a replacement
      // proposal left pending could be approved later and bring retired words back beside the
      // current ones. So a success leaves it approved (a re-approve is idempotent in estate: the same
      // `proposal:<id>` memory), and every failure rejects it, or says it may remain.
      type PendingMemory = { id: string; content: string; reach: string | null; facets: Record<string, unknown>; replaces: string | null };
      const pendingMemoryProposals = async (): Promise<PendingMemory[]> => {
        const raw = await estateTool('proposal.list', { kind_type: 'memory', state: 'pending' });
        const items = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['proposals'] : undefined;
        if (!Array.isArray(items)) throw new EstateMcpError('proposal.list returned an unexpected shape');
        return items.flatMap((i): PendingMemory[] => {
          const r = typeof i === 'object' && i !== null ? (i as Record<string, unknown>) : {};
          const payload = typeof r['payload'] === 'object' && r['payload'] !== null ? (r['payload'] as Record<string, unknown>) : {};
          const facets = typeof r['facets'] === 'object' && r['facets'] !== null ? (r['facets'] as Record<string, unknown>) : {};
          return typeof r['id'] === 'string'
            ? [{ id: r['id'], content: typeof payload['content'] === 'string' ? payload['content'] : '', reach: typeof payload['reach'] === 'string' ? payload['reach'] : null, facets, replaces: replacesOf(payload) }]
            : [];
        });
      };
      /** Reject these proposals; true only when the queue is read back with none of them pending. Each rejection
       *  that happened is recorded as crew's (crew#1261): `stale` for a superseded replacement, `withdrawn` for one
       *  this edit filed itself and is taking back. */
      const withdraw = async (ids: string[], reason: 'stale' | 'withdrawn' = 'withdrawn'): Promise<boolean> => {
        for (const id of ids) {
          if (await estateTool('proposal.reject', { id }).then(() => true, () => false)) recordProposalDecision(audit, actorOf(req), id, reason);
        }
        try {
          const still = new Set((await pendingMemoryProposals()).map((q) => q.id));
          return ids.every((id) => !still.has(id));
        } catch {
          return false;
        }
      };
      const queued = (ids: string[]): string => ` A proposal of the new words (${ids.join(', ')}) may still be pending: reject it on the approve page.`;
      const reapproveMemory = async (old: MemoryItem, content: string, beforeIds: ReadonlySet<string>): Promise<{ id: string } | { status: 409 | 502; error: string }> => {
        const reach = old.scope === '' ? 'project' : old.scope.startsWith('operator:') ? 'operator' : null;
        if (reach === null) {
          return { status: 409, error: `${old.id} is an approved learning at scope ${JSON.stringify(old.scope)}, which approval cannot place again; nothing changed` };
        }
        // The replacement names what it replaces, so approval can refuse it once that memory is gone.
        const payload: Record<string, unknown> = { content, reach, [REPLACES_KEY]: old.id };
        if (old.tier !== '') payload['tier'] = old.tier;
        // What was already queued, so a submit whose answer is lost can find the one it filed.
        let queuedBefore: Set<string>;
        try {
          queuedBefore = new Set((await pendingMemoryProposals()).map((q) => q.id));
        } catch (err) {
          return { status: 502, error: `reading the approve queue failed (${message(err)}); nothing changed` };
        }
        // The memory's OWN proposal must be settled first (codex r2 on crew#1546): estate writes `proposal:<id>`
        // before it records the approval, so a write that failed in between leaves it pending, and approving it after
        // this edit would bring the retired words back. Approving it again writes the same memory (idempotent).
        const sourcePid = old.id.slice(APPROVED_MEMORY_PREFIX.length);
        if (queuedBefore.has(sourcePid)) {
          await estateTool('proposal.approve', { id: sourcePid }).catch(() => undefined);
          try {
            queuedBefore = new Set((await pendingMemoryProposals()).map((q) => q.id));
          } catch (err) {
            return { status: 502, error: `settling ${old.id}'s own proposal could not be checked (${message(err)}); nothing changed` };
          }
          if (queuedBefore.has(sourcePid)) {
            return { status: 409, error: `${old.id}'s own proposal ${sourcePid} is still pending and could not be settled; approve or reject it on the approve page first. Nothing changed` };
          }
        }
        // Superseded replacements are settled too (coord merge check): one of this memory left pending by an edit that
        // never finished, or of a memory that is already gone, is rejected before the new one is filed.
        let superseded: string[];
        try {
          superseded = (await pendingMemoryProposals()).filter((q) => q.replaces !== null && (q.replaces === old.id || !beforeIds.has(q.replaces))).map((q) => q.id);
        } catch (err) {
          return { status: 502, error: `reading the approve queue failed (${message(err)}); nothing changed` };
        }
        if (superseded.length > 0 && !(await withdraw(superseded, 'stale'))) {
          return { status: 502, error: `an earlier replacement of ${old.id} (${superseded.join(', ')}) is still pending and could not be rejected; reject it on the approve page first. Nothing changed` };
        }
        let pid: string | null = null;
        let submitErr: unknown = null;
        try {
          const raw = await estateTool('proposal.submit', { kind_type: 'memory', payload, facets: old.facets });
          const id = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['id'] : undefined;
          if (typeof id === 'string' && id !== '') pid = id;
          else submitErr = new EstateMcpError('proposal.submit returned no proposal id');
        } catch (err) {
          submitErr = err;
        }
        if (pid === null) {
          // The submit may still have filed (a lost answer): find what it filed and withdraw it.
          // Ours = new since the snapshot, with these words, this reach and these facets (codex r2: words alone would
          // reject another caller's filing for another repository).
          const ours = (q: PendingMemory): boolean =>
            !queuedBefore.has(q.id) && q.content === content && (q.reach === null || q.reach === reach) && q.replaces === old.id &&
            Object.entries(old.facets).every(([k, v]) => q.facets[k] === v) && Object.keys(q.facets).every((k) => k in old.facets);
          let strays: string[];
          try {
            strays = (await pendingMemoryProposals()).filter(ours).map((q) => q.id);
          } catch (err) {
            return { status: 502, error: `filing the new words for approval failed (${message(submitErr)}) and the queue could not be re-read (${message(err)}).${queued(['unknown id'])}` };
          }
          const gone = strays.length === 0 || (await withdraw(strays));
          // A filing approved meanwhile is no longer pending: the store, not the queue, says whether it landed.
          let approvedCopies: string[] | null;
          try {
            approvedCopies = (await listAll()).filter((m) => m.id.startsWith(APPROVED_MEMORY_PREFIX) && !beforeIds.has(m.id) && m.content.trim() === content).map((m) => m.id);
          } catch {
            approvedCopies = null;
          }
          const landedNote =
            approvedCopies === null
              ? `; the store could not be re-read, so an approved copy of the new words may exist beside ${old.id}`
              : approvedCopies.length > 0
                ? `; an approved copy of the new words exists beside ${old.id}: ${approvedCopies.join(', ')}`
                : '';
          return {
            status: 502,
            error: `filing the new words for approval failed (${message(submitErr)})${landedNote === '' ? '; nothing changed' : landedNote}${gone ? '' : `.${queued(strays)}`}`,
          };
        }
        const newId = `${APPROVED_MEMORY_PREFIX}${pid}`;
        const approve = (): Promise<unknown> => estateTool('proposal.approve', { id: pid }).then(() => null, (err: unknown) => err);
        const approveErr = await approve();
        let landed: MemoryItem | undefined;
        try {
          landed = (await listAll()).find((m) => m.id === newId);
        } catch (err) {
          return { status: 502, error: `approving the new words could not be checked (${message(err)}); ${newId} may exist beside ${old.id}.${queued([pid])}` };
        }
        if (landed === undefined) {
          const gone = await withdraw([pid]);
          return { status: 502, error: `approving the new words failed (${approveErr === null ? 'no memory was written' : message(approveErr)}); nothing changed${gone ? '' : `.${queued([pid])}`}` };
        }
        // Taking a written replacement back out: its memory erased and its proposal never left pending.
        const undo = async (why: string): Promise<{ status: 502; error: string }> => {
          await estateTool('memory.erase', { id: newId }).catch(() => undefined);
          let erased = false;
          try {
            erased = !(await listAll()).some((m) => m.id === newId);
          } catch {
            // Reported below as not confirmed gone.
          }
          let settled = false;
          try {
            settled = !(await pendingMemoryProposals()).some((q) => q.id === pid) || (await withdraw([pid]));
          } catch {
            settled = await withdraw([pid]);
          }
          return {
            status: 502,
            error: erased
              ? `${why}; they were taken back out, so nothing changed${settled ? '' : `.${queued([pid])}`}`
              : `${why}; taking ${newId} back out was not confirmed, so both ${old.id} and ${newId} may remain${settled ? '' : `.${queued([pid])}`}`,
          };
        };
        if (landed.scope !== old.scope) {
          return undo(`the approved words landed at scope ${JSON.stringify(landed.scope)}, not ${JSON.stringify(old.scope)}`);
        }
        // The memory landed; its proposal must read approved. A write that landed before estate recorded the
        // approval leaves it pending: approve it again (the same memory), and undo the edit if that does not settle it.
        let pending: boolean;
        try {
          pending = (await pendingMemoryProposals()).some((q) => q.id === pid);
          if (pending) {
            await approve();
            pending = (await pendingMemoryProposals()).some((q) => q.id === pid);
          }
        } catch (err) {
          return undo(`the approval of the new words could not be confirmed (${message(err)})`);
        }
        if (pending) return undo('the approval of the new words stayed pending');
        return { id: newId };
      };
      try {
        // 1. The memory as it is: its tier, scope and facets ride onto the replacement.
        let before: MemoryItem[];
        try {
          before = await listAll();
        } catch (err) {
          return upstream('reading the memory store failed; nothing changed', err);
        }
        const old = before.find((m) => m.id === memoryId);
        if (old === undefined) return reply.code(404).send({ error: `no memory ${memoryId}` });
        if (old.content.trim() === content) {
          return reply.code(400).send({ error: 'the new words are the same as the memory\'s; nothing to change' });
        }
        // 2. Erase-by-id must exist before anything is written (wicked-estate#188). The probe names an
        //    id no memory carries, so it deletes nothing.
        try {
          await estateTool('memory.erase', { id: MEMORY_EDIT_PROBE_ID });
        } catch (err) {
          if (err instanceof EstateMcpError && err.code === -32602 && ESTATE_NO_ERASE_BY_ID.test(err.message)) {
            return reply.code(501).send({
              error: 'this wicked-estate cannot erase one memory by id (it needs wicked-estate#188), so it cannot replace one; nothing changed',
              code: 'estate_upgrade_required',
            });
          }
          return upstream('checking that the store can erase one memory failed; nothing changed', err);
        }
        // 3. The new words, as a new memory in the old one's place. An approved learning (estate's
        //    `proposal:` id, the only mark run-learnings recall admits: crew#1546) is replaced through
        //    the approval queue, so the replacement carries the mark too; a capture would mint a bare id
        //    and the edited learning would silently stop reaching briefs. Anything else is captured.
        let newId: string | null = null;
        if (memoryId.startsWith(APPROVED_MEMORY_PREFIX)) {
          const placed = await reapproveMemory(old, content, new Set(before.map((m) => m.id)));
          if ('error' in placed) return reply.code(placed.status).send({ error: placed.error });
          newId = placed.id;
        } else {
          const captureArgs: Record<string, unknown> = { content, scope: old.scope, facets: old.facets };
          if (old.tier !== '') {
            captureArgs['tier'] = old.tier;
            const kind = KIND_FOR_TIER[old.tier];
            if (kind !== undefined) captureArgs['kind'] = kind;
          }
          const beforeIds = new Set(before.map((m) => m.id));
          let captureErr: unknown = null;
          try {
            const captured = await estateTool('memory.capture', captureArgs);
            const id = typeof captured === 'object' && captured !== null ? (captured as Record<string, unknown>)['memory_id'] : undefined;
            if (typeof id === 'string' && id !== '') newId = id;
            else captureErr = new EstateMcpError('memory.capture returned no memory_id');
          } catch (err) {
            captureErr = err;
          }
          if (newId === null) {
            // The capture may still have written (a lost answer): look before saying nothing changed.
            let now: MemoryItem[];
            try {
              now = await listAll();
            } catch (err) {
              return reply.code(502).send({
                error: `writing the new words did not answer as expected (${message(captureErr)}) and the store could not be re-read (${message(err)}); a copy of the new words may exist beside ${memoryId}`,
              });
            }
            const copies = now.filter((m) => !beforeIds.has(m.id) && m.content.trim() === content && m.scope === old.scope);
            if (copies.length !== 1) {
              return reply.code(502).send({
                error: copies.length === 0
                  ? `writing the new words failed (${message(captureErr)}); nothing changed`
                  : `writing the new words did not answer as expected (${message(captureErr)}); ${copies.length} copies of them now exist beside ${memoryId}: ${copies.map((m) => m.id).join(', ')}`,
              });
            }
            newId = copies[0]!.id;
          }
        }
        // 4. The old memory out.
        let eraseErr: unknown = null;
        let deleted: unknown;
        try {
          deleted = deletedCount(await estateTool('memory.erase', { id: memoryId }));
        } catch (err) {
          eraseErr = err;
        }
        if (eraseErr === null && deleted === 1) {
          const body: EditMemoryResponse = { memory_id: newId, retired: memoryId };
          return body;
        }
        const why = eraseErr !== null ? `retiring ${memoryId} failed (${message(eraseErr)})` : `retiring ${memoryId} removed ${String(deleted)} memories, expected 1`;
        // 5. Reconcile: what is in the store now decides the answer, never the failed call.
        const present = async (): Promise<Set<string>> => new Set((await listAll()).map((m) => m.id));
        let ids: Set<string>;
        try {
          ids = await present();
        } catch (err) {
          return reply.code(502).send({ error: `${why}, and the store could not be re-read (${message(err)}); ${newId} was written and ${memoryId} may remain` });
        }
        if (!ids.has(memoryId) && ids.has(newId)) {
          // The retire landed even though its answer did not: the edit is complete.
          const body: EditMemoryResponse = { memory_id: newId, retired: memoryId };
          return body;
        }
        if (!ids.has(newId)) {
          return reply.code(502).send({ error: ids.has(memoryId) ? `${why}; nothing changed` : `${why}; neither ${memoryId} nor ${newId} is in the store now` });
        }
        // Both are there: take the new copy back out, then check that it is gone.
        try {
          await estateTool('memory.erase', { id: newId });
        } catch {
          // Checked below: the store, not the call, says whether it is gone.
        }
        try {
          ids = await present();
        } catch (err) {
          return reply.code(502).send({ error: `${why}; taking ${newId} back out could not be checked (${message(err)}), so both ${memoryId} and ${newId} may remain` });
        }
        return reply.code(502).send({
          error: ids.has(newId) ? `${why}; taking ${newId} back out failed, so both ${memoryId} and ${newId} remain` : `${why}; the new copy was taken back out, so nothing changed`,
        });
      } catch (err) {
        return upstream('editing the memory failed', err);
      } finally {
        memoryEditsInFlight.delete(memoryId);
      }
    },
  );

  // ── Projects (DES-PROJECT-001) — the 9-route experience-plane surface ────────
  registerProjectRoutes(app, adapter, { ...projects, settings: projectSettings, runHiddenFrom, chatHiddenFrom: (req, chatId) => chatHiddenFrom(chatRunPrivacy, chatId, actorOf(req).id) }, security);
  // crew#371: a project's requirements / domain / coverage, folded over its repos' own reads.
  registerProjectAggregateRoutes(app, adapter);
  // crew#372: draft a product plan from selected requirements, as a governed run via POST /runs.
  registerProductRoutes(app, adapter, launchRun);

  // ── Capture (Studio OS behaviour 8) — notes and photos → a project-filed run whose output is
  // proposals in the queue above; the launch is POST /runs itself (api/capture.ts).
  registerCaptureRoutes(app);
  // The Demo experience (studio#373): the demo preset's launch, view, files and script edit.
  registerDemoRoutes(app, adapter, launchRun, demoDeps);
  // WT-W3: the storyline PUT checks the open gate through the same resolution the gate routes use.
  registerWalkthroughRoutes(app, adapter, { resolveOpenGate, audit });

  // ── Presets (DES-TEAMING-002 §8.4, seam C2) — saved phase selections in the engine's store;
  // a launch names one via `workflow`, and the ENGINE resolves it.
  registerPresetRoutes(app, adapter, security);

  // ── Team (DES-TEAMING-002 T8) — reads and commands over the engine; the live stream is the
  // teamEvent relay (team/ws-relay.ts). Crew publishes no team fact (§4.0).
  registerTeamRoutes(app, adapter, security, {
    exclusive: decideExclusively,
    judge: gateForDecision,
    expect: expectFor,
    changed: gateChangedRefusal,
    // crew#1157 / crew#1259: these chat runs may not add a step that could write.
    readOnlyRefusal: (runId, plan) => chatPlanRefusal(runId, { plan }),
  });

  // ── Campaigns (crew#342 + TH-9) — the engine's durable Run-DAG scheduler over REST ──────────
  // Progress streams as campaign* CoreEvents on the existing allowlist-free /ws relay; these
  // routes are launch/resume/cancel + the reads a scoreboard builds from. The GET routes join
  // per-member delivery (wicked-studio#27) with the SAME machinery the run DTOs use — one
  // sessionsDetail() per request, the shared TTL-memoized vacuity probes, never a per-node fetch.
  registerCampaignRoutes(app, adapter, {
    audit,
    actorOf,
    // Owner-only chat runs never appear in a campaign rollup or group (their titles would).
    runHiddenFrom,
    // The roster WITH crew's standing (F-086 — parity with POST /runs and POST /testing/*): the
    // adapter turns `council_eligible` into the engine's per-seat bench at launch, per campaign
    // node (`core/engine-roster.ts` `engineCampaignDef`), so a signed-out seat is never convened
    // by a campaign node either.
    roster: () => rosterWithStanding(),
    groupIndex,
    // Wave 6 (F-7R2-014): the registered test sets ride beside the campaigns + groups.
    testSets,
    deliveryUrlFor: (runId) => deliveryIndex.urlFor(runId),
    deliveryPushedFor: (runId) => deliveryIndex.pushedFor(runId),
    vacuity: vacuityProbes,
    // A non-probe derivation throw in the rollup is a defect — error level, loud in diagnostics.
    logDefect: (m) => app.log.error(m),
    // crew#481: the SAME def-awareness the run DTOs apply — one predicate, every surface.
    canDeliver,
  });

  // ── Governance wiki management (wiki-mgmt) — scoreboard + honest empty-state meta ──────────
  // Browse (`GET /governance/rules` + facets) and retire (`DELETE /governance/rules/:id`) stay
  // ABOVE with the other governance routes; this registers only the wiki-specific reads.
  // Both wiki reads feed the Steering page header too — they stay, unchanged (STEERING).
  registerGovernanceWikiRoutes(app, adapter);

  // ── Steering management (STEERING program) — batch import + "add with chat" authoring ──────
  // Per-rule CRUD stays ABOVE with the other governance routes (a steering rule IS a
  // conformance rule); this registers only the import batch and the governed authoring launch.
  registerGovernanceSteeringRoutes(app, adapter, {
    audit,
    actorOf,
    // Standing too (F-086 parity): the steering-author run launches through `launchRun`, whose
    // roster translation (`engineRosterJson`) already benches `council_eligible: false` seats.
    roster: () => rosterWithStanding(),
    // So the steering-author run's `run.launched` entry stamps `created_at` live too (Copilot #466).
    runTimingIndex,
  });

  // ── Testing (crew-testing) — governance evals + eval corpora + the recon trigger ────────────
  // Run the evals (does the steering corpus catch what it claims to?) and import a named eval
  // corpus — both presence-gated on the engine's evals bindings (501 on wicked-core-ts < 0.7.5).
  // POST /testing/recon launches governed recon runs (the multiscope fan-out), so it gets the
  // roster and the SAME membership plumbing POST /runs files projectId launches through.
  registerTestingRoutes(app, adapter, {
    audit,
    actorOf,
    // The roster WITH crew's standing (wave 6): the adapter turns `council_eligible` into the
    // engine's per-seat bench at launch, and the author response's `plan.seats` reads it.
    roster: () => rosterWithStanding(),
    projects: { bus: projects.bus, index: projects.index },
    // The author launch files each run under its repo's `qe-tests-<repo>` label (F-7R2-014).
    groupIndex,
    // So the recon fan's `run.launched` entries stamp `created_at` live too (Copilot #466), not
    // just after a restart re-hydrates the trail.
    runTimingIndex,
    // The eval history store: `createServer` supplies a real one (state-home-rooted); a
    // directly-driven route set records nothing unless it injects one (no `~/.wicked-crew` writes).
    ...(runtime.evalStore !== undefined ? { evalStore: runtime.evalStore } : {}),
  });

  // ── Default evals (DES-DEFAULT-EVALS-001) — the system's own judgments, scored against what happened ─────
  // Read-only over the run store (sessions, events, the operator's decisions, QE ledgers, the latest steering
  // eval); the only write is the report, under the eval store's root.
  const defaultEvalDeps: DefaultEvalDeps = {
    ...(runtime.defaultEvalStore !== undefined ? { store: runtime.defaultEvalStore } : {}),
    // Served runs, as GET /runs serves them: the derived title and the project membership join (codex r1).
    // Private chat runs (and decisions of private chats) are no eval or judge input in team mode: raw text, ids and titles
    // could ride into scores and reports that the whole team reads.
    runs: async () => (await adapter.sessionsDetail()).filter((v) => !plainChatRunHidden(chatRunPrivacy, v.session.id, undefined)).map(decorateRun) as unknown as RunLike[],
    events: async (id) => (typeof adapter.runEvents === 'function' ? ((await adapter.runEvents(id)) as unknown as EventLike[] | null) : null),
    decisions: () => (runtime.decisionLedger?.list({}).filter((d) => (d.origin.chat_id === undefined || !chatHiddenFrom(chatRunPrivacy, d.origin.chat_id, undefined))
      && (d.origin.run_id === undefined || !plainChatRunHidden(chatRunPrivacy, d.origin.run_id, undefined))) ?? []) as unknown as DecisionLike[],
    ...(runtime.evalStore !== undefined ? { steeringEvals: runtime.evalStore } : {}),
    replay: defaultReplaySet({ gardenRoot: gardenRootFor(process.env) }),
  };
  registerDefaultEvalRoutes(app, defaultEvalDeps);

  // ── Skills (skills keystone) — the file manager over the daemon-owned garden plugin root ─────
  // Manifest + typed reads, guarded CAS writes, refresh/publish/analyze. `createServer` injects the
  // runtime it booted (store seeded from the installed plugin, snapshot published); a
  // directly-driven route set answers 503 unless a test injects one over a fixture root.
  registerSkillsRoutes(app, {
    ...(runtime.skills !== undefined ? { runtime: runtime.skills } : {}),
    ...(runtime.skillUsage !== undefined ? { usage: runtime.skillUsage } : {}),
    ...(seatProbe !== undefined ? { isUnitToken: seatProbe } : {}),
    audit,
    actorOf,
    log: (m) => app.log.warn(m),
  });

  // ── MCP tools registry (DES-MCP-TOOLS-001 S2) — upstream servers, their tools, their secrets ─
  // Preview-bound saves, the tool diff on test, and a secret route that never answers the value.
  // S6: the policy preview and the approvals, over the same registry and the engine's rule store.
  const mcpPolicies =
    runtime.mcp !== undefined
      ? new McpPolicies(runtime.mcp, {
          listRules: () => adapter.listConformanceRules(),
          upsertRule: (rule) => adapter.upsertConformanceRule(rule),
          previewCalls: (json) => adapter.previewMcpCalls(json),
        })
      : undefined;
  // The MCP inspector bridge (DES-MCP-INSPECTOR-001): live sessions to MCP servers for studio's
  // `mcp-server` editor host; registry servers resolve through the same registry and secrets.
  registerMcpInspectRoutes(app, {
    terminals,
    ...(runtime.mcp !== undefined ? { registry: runtime.mcp } : {}),
    log: (m) => app.log.info(m),
  });
  registerMcpRoutes(app, {
    ...(runtime.askServer !== undefined ? { askServer: runtime.askServer } : {}),
    ...(runtime.mcp !== undefined ? { registry: runtime.mcp, toolLister: () => CoreAdapter.mcpToolLister() } : {}),
    // DES-CATALOG-002 §2.3: a `detect-shape` run is listed no tool (its fence is its identity).
    fence: daemonRunFence((runId) => adapter.launchedWorkflowOfRun(runId)),
    // (DES-CATALOG-002 CS10) A unit is listed no tool of a source its job did not pick (the broker refuses the call too).
    ...(runtime.runSourcePicks !== undefined ? { picks: runtime.runSourcePicks } : {}),
    ...(runtime.mcpBroker !== undefined ? { broker: runtime.mcpBroker } : {}),
    ...(runtime.dataGate !== undefined ? { gate: runtime.dataGate } : {}),
    ...(mcpPolicies !== undefined ? { policies: mcpPolicies } : {}),
    ...(runtime.mcpCalls !== undefined ? { usage: runtime.mcpCalls } : {}),
    // (crew#1514) A rename lists the apps that use the source.
    ...(runtime.apps !== undefined ? { appsUsing: (name: string) => runtime.apps!.appsUsing(name) } : {}),
    // (crew#1906) A rename withdraws the old name's row-write grants.
    ...(appsWritePath !== undefined ? { rowWriteGrants: appsWritePath } : {}),
    audit,
    actorOf,
  });
  // Local model backends (core#2204 follow-up): declared in Settings, rendered to the TOML core reads and exported as
  // WICKED_LOCAL_MODELS_FILE on every change; the boot export is awaited in server.ts (a host-set variable wins and pins the setting).
  const localModelsSecrets = platformSecretStore();
  const localModels = new LocalModelsStore(localModelsSecrets);
  registerLocalModelsRoutes(app, { store: localModels, secrets: localModelsSecrets, audit, actorOf });
  registerAuthTokenRoutes(app, { store: security.tokens ?? null, audit, actorOf, mode: security.authMode });
  // Apps data sources (DES-APPS-001 §5): the source sheet's routes over the same registry. "Ask a
  // question of this data" drafts through the standing-order parse's one-shot seat turn (one seat, one
  // `understand` step, never the warm chat pool).
  registerSourceRoutes(app, {
    ...(runtime.mcp !== undefined ? { registry: runtime.mcp } : {}),
    audit,
    actorOf,
    // (K2b) Allow writes off withdraws the source's row-write grants.
    ...(appsWritePath !== undefined ? { rowWriteGrants: appsWritePath } : {}),
    draft: seatTurn({ adapter, roster: rosterWithStanding }),
    ...(runtime.dataGate !== undefined ? { gate: runtime.dataGate } : {}),
  });
  // DES-KNOWLEDGE-DATA-001 §7.1, §7.9: the per-source agent switches (human-only) and the read record.
  registerGateRoutes(app, {
    ...(runtime.mcpRegistryStore !== undefined ? { store: runtime.mcpRegistryStore } : {}),
    ...(runtime.sourceReads !== undefined ? { record: runtime.sourceReads } : {}),
    audit,
    actorOf,
    runHiddenFrom,
  });
  // DES-PM-001 §3.3: tracker links (human-only), on the PM source's registry entry, projected into estate.
  registerTrackerRoutes(app, {
    ...(runtime.mcpRegistryStore !== undefined ? { store: runtime.mcpRegistryStore } : {}),
    ...(runtime.dataGate !== undefined ? { pm: runtime.dataGate.pm } : {}),
    projects: {
      get: (id) => adapter.projectGet(id),
      repos: (id) => repoMembersOf(id),
      ofRepo: (id) => adapter.memberProjects('crew.repo', id),
      allRepos: async () => (await adapter.listRepos()).map((r) => r.id),
    },
    audit,
    actorOf,
    ...(runtime.trackerProjector !== undefined ? { projection: runtime.trackerProjector.projection, changed: (_source: string, trackerId: string) => runtime.trackerProjector?.changed(trackerId) } : {}),
  });
  // DES-PM-001 §5: governed actions on a run's issues (comment, transition), human-only, asked every time in v1.
  registerTrackerActionRoutes(app, {
    ...(runtime.mcpRegistryStore !== undefined ? { store: runtime.mcpRegistryStore } : {}),
    ...(runtime.dataGate !== undefined ? { pm: runtime.dataGate.pm } : {}),
    ...(runtime.trackerAddresses !== undefined ? { addresses: runtime.trackerAddresses } : {}),
    runScope: async (runId) => {
      const run = await adapter.runView(runId);
      if (run === undefined) return null;
      const projectId = projects.index.projectOf(runId) ?? (await adapter.memberProjects('crew.run', runId).catch(() => []))[0] ?? null;
      return { projectId, repoId: run.session.repo_ref ?? null };
    },
    members: repoMembersOf,
    audit,
    actorOf,
  });
  // crew#372: publish a finished compose's plan as GitHub issues of a project-linked tracker (human-only, card first).
  registerProductPublishRoutes(app, {
    ...(runtime.mcpRegistryStore !== undefined ? { store: runtime.mcpRegistryStore } : {}),
    ...(runtime.dataGate !== undefined ? { pm: runtime.dataGate.pm } : {}),
    projectExists: async (id) => (await adapter.projectGet(id).catch(() => null)) !== null,
    composeOf: (runId) => runTimingIndex.composeOf(runId),
    runView: (runId) => adapter.runView(runId),
    workOutput: (unitId) => adapter.workOutput(unitId),
    audit,
    actorOf,
  });
  // DES-KNOWLEDGE-DATA-001 §10 (B4): profile a source into data-shape proposals, and the Knowledge map (both human-only).
  registerShapeRoutes(app, {
    ...(runtime.mcp !== undefined ? { registry: runtime.mcp } : {}),
    ...(runtime.dataGate !== undefined ? { gate: runtime.dataGate } : {}),
    estate: estateTool,
    repos: () => adapter.listRepos(),
    repoGraphIndexed: (repoId) => adapter.repoGraphIndexed(repoId),
    audit,
    actorOf,
    ...(runtime.dataGate !== undefined
      ? {
          trackers: async () => (await runtime.dataGate!.pm.entries()).flatMap((e) => e.trackers.map((t) => ({ id: t.id, source: e.name, key: t.key, label: t.label }))),
          projects: async () => (await adapter.projectList()).map((p) => ({ id: p.id, name: p.name })),
        }
      : {}),
    ...(appsKnowledge !== undefined ? { knowledge: appsKnowledge } : {}),
  });

  // ── The wicked-interactive bridge, reverse-proxied (DES-MERGE-001 §5.3/§7.2) ──
  // Mounted BESIDE the routes above and under the same `${V}` prefix, so it inherits one
  // origin, one auth hook, and one CORS posture — the whole point of slice 1.
  // ONE pool, shared with the governed doc-delete route below: two pools over one root would
  // race each other into starting duplicate bridges.
  /** The project's video and document tool (its interactive bridge, reuse-or-start) as a caller of its HTTP surface;
   *  `null` = no such project. One caller for the run's "Edit the cut" import and the chat's cut changes. */
  type BridgeHttp = (method: 'GET' | 'POST' | 'PUT', path: string, body?: Buffer | Record<string, unknown>, opts?: { timeoutMs?: number }) => Promise<{ status: number; body: Record<string, unknown> }>;
  /** `actor` is the signed-in person the call is made for (a route's `req.actor`); the daemon itself when absent. */
  const bridgeCallFor = async (projectId: string, actor?: Actor): Promise<BridgeHttp | null> => {
    const root = await projectDocsRoot(adapter, projectSettings, projectId);
    if (root === null) return null;
    const bridge = await interactiveBridges.ensure(root);
    const send: BridgeHttp = async (method, path, body, opts) => {
      const raw = Buffer.isBuffer(body);
      const res = await fetch(`http://${bridge.host}:${bridge.port}${path}`, {
        method,
        ...(body === undefined ? {} : {
          headers: { 'content-type': raw ? 'application/octet-stream' : 'application/json' },
          body: raw ? new Uint8Array(body) : JSON.stringify(body),
        }),
        // A segment upload or a render (ffmpeg) can take minutes on a loaded host.
        signal: AbortSignal.timeout(opts?.timeoutMs ?? 600_000),
      });
      let parsed: Record<string, unknown> = {};
      try {
        const j: unknown = await res.json();
        if (j !== null && typeof j === 'object' && !Array.isArray(j)) parsed = j as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      return { status: res.status, body: parsed };
    };
    // crew#2206/#2210: a `POST /api/docs` that names a project makes the bridge call back into this daemon (read the
    // project, attach the document), and an auth-required daemon honours that only while a create for the project is
    // open. The browser's create opens it in the proxy; every create crew makes ITSELF (a demo run's document) opens it
    // here, for the person it acts for, so the bridge's credential never opens without one (no broader grant). The
    // bridge writes the base it dialled (key included) into the new document's breadcrumb: scrubbed after, as there.
    return async (method, path, body, opts) => {
      if (method !== 'POST' || path !== '/api/docs') {
        // Native imports and chat recuts call Interactive directly, with the same palette scope as the proxy.
        const endVideo = interactiveBridges.openVideoPalette?.(root, projectId, actor ?? { id: 'daemon', kind: 'system', trust: 'operator' }, method, path);
        try {
          return await send(method, path, body, opts);
        } finally {
          endVideo?.();
        }
      }
      const end = interactiveBridges.openCreate(projectId, actor ?? { id: 'daemon', kind: 'system', trust: 'operator' });
      if (end === null) return { status: 503, body: { code: 'create_in_progress', error: 'another document is being created in this project right now; nothing was created, retry in about 5 seconds' } };
      const startedAt = Date.now() - 2000;
      let hold = false;
      try {
        const answer = await send(method, path, body, opts);
        return { status: answer.status, body: JSON.parse(scrubBridgeKey(JSON.stringify(answer.body))) as Record<string, unknown> };
      } catch (err) {
        hold = !neverReachedBridge(err); // a request that may have reached the bridge may still be running: its grant runs out on its own
        throw err;
      } finally {
        if (!hold) end();
        scrubWithRetries(root, startedAt);
      }
    };
  };
  /** (studio#1140 (a)) The video tool as the chat's cut reads and Go call it: a read is quick, a recut renders (up to
   *  two ffmpeg passes of 180 s each, plus the probe and writes). */
  const cutBridgeFor = async (projectId: string): Promise<CutBridgeCall | null> => {
    const call = await bridgeCallFor(projectId);
    if (call === null) return null;
    return (method, path, body) => call(method, path, body, { timeoutMs: method === 'GET' ? 30_000 : 900_000 });
  };
  const interactiveBridges =
    runtime.interactiveBridges ??
    new InteractiveBridgePool({
      allowLocalFilePicker: security.authMode === 'off',
      log: (m) => app.log.warn(m),
      debug: (m) => app.log.debug(m),
      // #298: the daemon's own origin, read LAZILY off the bound server — the pool is built
      // before `listen`, but only consulted while serving a request, i.e. once bound. The
      // pool POSTs it to the bridge's /api/studio-origin on start/adopt so the bridge's
      // `GET /` redirects into studio.
      studioOrigin: () => boundOrigin(app.server.address()),
      // F-043: the bridge emits where this daemon's interactive seams read — one bus per daemon.
      busDataDir: runtime.interactiveBridgeBusDataDir ?? null,
    });
  // The seat images row (`seat_images`) and its fix: the engine's `seat-image status --json`, read
  // per request, and one background `seat-image build` at a time.
  const coreExe = (): string | null => process.env['WICKED_CORE_EXE'] || null;
  const seatImageRebuilder = runtime.seatImageRebuilder ?? new SeatImageRebuilder(coreExe);
  const clusterInstaller = runtime.clusterInstaller ?? new ClusterInstaller();
  // The restart LATCH: set in the same tick as restart's busy check (before any await), never cleared (the process is about
  // to exit). From then on neither the install nor the seat image rebuild may start, so no subprocess is ever started
  // into a daemon that is leaving, and the busy check below stays true up to the exit.
  let restarting = false;
  const RESTARTING = 'the daemon is restarting; try again once it is back';
  const setup = new ClusterSetup(clusterSystemExec);
  const setupEnv = () => {
    const db = typeof adapter.dbPath === 'string' && adapter.dbPath && adapter.dbPath !== ':memory:' ? adapter.dbPath : null;
    const env = setupEnvironment(coreExe(), db ? stateHomeOfDb(db) : null, isContainerSeatFloor(), Boolean(process.env[SCRATCH_ENV_ID]));
    if (env.access === 'ready' && security.authMode !== 'required') {
      // A local loopback caller has no authenticated identity. On the Mac
      // require independent confirmation before resolving the account file.
      if (process.platform !== 'darwin') return { access: 'admin' as const };
      env.runtime.macConfirmation = true;
    }
    return env;
  };
  const setupBusy = () => restarting || clusterInstaller.current()?.running === true
    || seatImageRebuilder.current()?.running === true || setup.current()?.state === 'running';
  const humanAdmin = (actor: Actor) => isHumanOperator(actor) && trustAtLeast(actor, 'admin');
  const setupDenied = 'Only a human administrator can check or change the runtime.';
  const recordSetupRejection = async (req: FastifyRequest, reason: string, ref?: string): Promise<void> => {
    try {
      await audit.recordDurable('system.cluster.setup.rejected', actorOf(req),
        { detail: { reason, ...(ref ? { reviewRef: reviewReference(ref) } : {}) } });
    } catch {
      // Keep the refusal and its status even when the audit disk is full.
      req.log.warn('Could not save the rejected runtime setup request.');
    }
  };
  app.get(
    `${V}/system/cluster/options`,
    { config: { manifest: { responseType: 'ClusterSetupOptions', statusCodes: [200, 403, 503] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!(await seatTokenClear(req, reply, actor, seatProbe, setupDenied))) return reply;
      // Preparing the skill environment can take minutes on first use.
      // Local checks and progress do not depend on these optional guides.
      const list = runtime.skills?.preparingGuides
        ? { state: 'loading' as const, choices: [] }
        : await capabilityGuides(runtime.skills, INFRASTRUCTURE);
      // Setup can publish a worker profile during the async guide read.
      // Read access and progress together so success never keeps the form open.
      const environment = humanAdmin(actor) ? setupEnv() : null;
      const access = environment?.access ?? 'admin';
      const desktop = environment?.access === 'ready' && environment.runtime.config === null;
      const macConfirmation = environment?.access === 'ready' && environment.runtime.macConfirmation;
      const status = humanAdmin(actor) ? setup.current() : null;
      reply.header('Cache-Control', 'no-store');
      return reply.send({ access, status, ...(desktop ? { desktopConfig: true } : {}), ...(macConfirmation ? { macConfirmation: true } : {}),
        guides: list.choices.map((r) => r.guide), guidance: list.state } satisfies ClusterSetupOptions);
    },
  );
  app.post(
    `${V}/system/cluster/inspect`,
    { config: { manifest: { requestType: 'ClusterInspectionRequest', responseType: 'ClusterInspection', statusCodes: [200, 400, 403, 409, 503] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!humanAdmin(actor)) return reply.code(403).send({ error: setupDenied });
      if (!(await seatTokenClear(req, reply, actor, seatProbe, setupDenied))) return reply;
      const body = inspectBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Enter a Kubernetes context name from the trusted configuration on this machine.' });
      const env = setupEnv();
      if (env.access !== 'ready') return reply.code(503).send({ error: 'The local runtime is not available for setup. Check the prerequisites in Seats.' });
      if (setupBusy()) return reply.code(409).send({ error: 'Wait for the running system action to finish.' });
      const useDesktop = body.data.useDesktopConfig === true;
      if (useDesktop !== (env.runtime.config === null)) return reply.code(409).send({ error: 'Refresh the setup options and choose the source for this check.' });
      const source = useDesktop ? 'desktop' : 'configured';
      const context = body.data.context;
      const limited = () => {
        audit.record('system.cluster.inspect', actor, { detail: { inspected: false, source, reason: 'mac_prompt_limited' } });
        return reply.code(409).send({ code: 'mac_prompt_limited', error: 'Wait two minutes before asking the Mac for another check.' });
      };
      if (env.runtime.macConfirmation && !body.data.confirmationCode) {
        const confirmationCode = setup.challenge(env.runtime, actor.id, context, useDesktop);
        if (!confirmationCode) return limited();
        audit.record('system.cluster.challenge', actor, { detail: { source, context } });
        reply.header('Cache-Control', 'no-store');
        return reply.code(409).send({ code: 'mac_verification', confirmationCode, error: 'Enter the six digits on the Studio Mac.' });
      }
      const result = await setup.inspect(env.runtime, actor.id, context, useDesktop, body.data.confirmationCode)
        .catch((e: unknown) => { if (e instanceof MacCheckDeclined || e instanceof MacPromptLimited) return e; throw e; });
      if (result instanceof MacPromptLimited) return limited();
      if (result instanceof MacCheckDeclined) {
        audit.record('system.cluster.inspect', actor, { detail: { inspected: false, source, reason: 'confirmation_required' } });
        return reply.code(403).send({ code: 'confirmation_required', error: 'Check cancelled or expired. Enter the code on the Studio Mac to allow this check.' });
      }
      audit.record('system.cluster.inspect', actor, { detail: { inspected: result !== null, context, source, target: result?.target, modes: result?.allowedModes,
        reviewRef: result ? reviewReference(result.review) : undefined,
        confirmedBy: result ? (env.runtime.macConfirmation ? 'mac_dialog' : 'administrator') : undefined } });
      if (!result) return reply.code(409).send({ error: 'Could not verify that context. Check that Kubernetes is running, the context exists, and you can read cluster status. Nothing changed.' });
      reply.header('Cache-Control', 'no-store');
      return reply.send(result);
    },
  );
  app.post(
    `${V}/system/cluster/setup`,
    { config: { manifest: { requestType: 'ClusterSetupRequest', responseType: 'ClusterSetupStatus', statusCodes: [202, 400, 403, 409, 503] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!humanAdmin(actor)) return reply.code(403).send({ error: setupDenied });
      if (!(await seatTokenClear(req, reply, actor, seatProbe, setupDenied))) return reply;
      const body = setupBody.safeParse(req.body);
      if (!body.success) {
        await recordSetupRejection(req, 'invalid_request');
        return reply.code(400).send({ error: 'Confirm the mode and the exact target you reviewed.' });
      }
      const env = setupEnv();
      if (env.access !== 'ready') {
        await recordSetupRejection(req, 'unavailable', body.data.review);
        return reply.code(503).send({ error: 'This runtime is not available for setup.' });
      }
      if (setupBusy()) {
        await recordSetupRejection(req, 'busy', body.data.review);
        return reply.code(409).send({ error: 'Wait for the running system action to finish.' });
      }
      const { mode, target, context } = body.data;
      const review = { mode, target, context, prepareImage: body.data.prepareImage === true, source: env.runtime.config === null ? 'desktop' : 'configured',
        reviewRef: reviewReference(body.data.review) };
      const started = setup.start(env.runtime, actor.id, {
        mode, target, context, review: body.data.review, ...(body.data.prepareImage ? { prepareImage: true } : {}),
      },
        async (namespace) => {
          await audit.recordDurable('system.cluster.setup', actor, { detail: { ...review, namespace,
            confirmedBy: env.runtime.macConfirmation ? 'mac_dialog' : 'administrator' } });
        },
        async (end) => {
          await audit.recordDurable('system.cluster.outcome', actor, { detail: { ...review, state: end.state, reason: end.reason, left: end.left } });
          if (end.state === 'succeeded') {
            try { rosterWithStanding.workerChecks?.onRuntimeReady?.(); }
            catch { req.log.warn('The connected worker could not start its automatic checks.'); }
          }
        });
      if (!started) {
        await recordSetupRejection(req, 'review_invalid', body.data.review);
        return reply.code(409).send({ error: 'Check the context again. This preview expired, changed, or was already used.' });
      }
      return reply.code(202).send(started);
    },
  );
  const seatImageStatus = runtime.seatImageStatus ?? seatImageStatusVia(coreExe);
  // The roster's seats (on the container floor every seat runs in an image); `null` when unreadable.
  const rosterSeatsNow = (): RosterSeatLike[] => {
    try {
      return rosterWithStanding() as unknown as RosterSeatLike[];
    } catch {
      return [];
    }
  };
  const rosterSeatClis = (): string[] | null => {
    try {
      return rosterWithStanding().map((r) => String(r.key));
    } catch {
      return null;
    }
  };

  // Run the same engine-owned refresh as startup, including a fresh exercise
  // for unchanged images. No package, executable or image comes from the client.
  app.post(
    `${V}/system/seat-images/check`,
    { config: { manifest: { responseType: 'CheckSeatImagesResponse', statusCodes: [202, 403, 409, 503] } } },
    async (req, reply) => {
      if (!isHumanOperator(actorOf(req))) return reply.code(403).send({ error: 'Only a person can check for worker updates' });
      const checks = rosterWithStanding.workerChecks;
      if (!checks || !isContainerSeatFloor()) {
        return reply.code(503).send({ started: false, reason: 'Worker updates are unavailable on this server.' } satisfies CheckSeatImagesResponse);
      }
      if (restarting || setup.current()?.state === 'running' || clusterInstaller.current()?.running === true || seatImageRebuilder.current()?.running === true) {
        return reply.code(409).send({ started: false, reason: 'Wait for the current maintenance to finish.' } satisfies CheckSeatImagesResponse);
      }
      if (!checks.refresh()) {
        return reply.code(409).send({ started: false, reason: 'Worker checks are already running.' } satisfies CheckSeatImagesResponse);
      }
      return reply.code(202).send({ started: true } satisfies CheckSeatImagesResponse);
    },
  );

  // ── POST /system/seat-images/rebuild — the seat images row's fix (api-types 0.162.0) ──
  // A person's only: it builds images in the container runtime for minutes. One at a time; the
  // progress reads on the `seat_images` row.
  app.post(
    `${V}/system/seat-images/rebuild`,
    { config: { manifest: { responseType: 'RebuildSeatImagesResponse', statusCodes: [202, 403, 409, 503] } } },
    async (req, reply) => {
      if (!isHumanOperator(actorOf(req))) return reply.code(403).send({ error: 'Only a person can rebuild the seat images' });
      if (!isContainerSeatFloor()) {
        const out: RebuildSeatImagesResponse = { started: false, reason: 'seats run on the host floor: there are no seat images to rebuild', rebuild: null };
        return reply.code(503).send(out);
      }
      if (restarting || setup.current()?.state === 'running' || clusterInstaller.current()?.running === true) {
        const out: RebuildSeatImagesResponse = { started: false, reason: restarting ? RESTARTING : 'a cluster install is running; rebuild when it has finished', rebuild: seatImageRebuilder.current() };
        return reply.code(409).send(out);
      }
      if (rosterWithStanding.workerChecks?.running()) {
        return reply.code(409).send({ started: false, reason: 'Worker checks are running.', rebuild: null } satisfies RebuildSeatImagesResponse);
      }
      // A rebuild already running is 409 before anything else is asked of a busy runtime.
      const active = seatImageRebuilder.current();
      if (active?.running === true) {
        const out: RebuildSeatImagesResponse = { started: false, reason: 'a rebuild is already running', rebuild: active };
        return reply.code(409).send(out);
      }
      // The roster's seats the engine has a seat image for (it refuses a name it does not know).
      const roster = rosterSeatClis();
      if (roster === null) {
        const out: RebuildSeatImagesResponse = { started: false, reason: 'the roster could not be read', rebuild: active };
        return reply.code(503).send(out);
      }
      const st = await settleWithin(seatImageStatus, PROBE_TIMEOUT_MS);
      if (st.kind !== 'ok' || st.value === null) {
        const why = st.kind === 'timeout' ? 'the engine did not answer its seat image status in time' : st.kind === 'error' ? homeless(st.error) : 'the engine gave no seat image status';
        const out: RebuildSeatImagesResponse = { started: false, reason: why, rebuild: seatImageRebuilder.current() };
        return reply.code(503).send(out);
      }
      const known = new Set(st.value.seats.map((x) => x.cli));
      // Re-checked after the awaits above: a restart (or an install) that latched meanwhile wins.
      if (restarting || setup.current()?.state === 'running' || clusterInstaller.current()?.running === true) {
        const out: RebuildSeatImagesResponse = { started: false, reason: restarting ? RESTARTING : 'a cluster install is running; rebuild when it has finished', rebuild: seatImageRebuilder.current() };
        return reply.code(409).send(out);
      }
      const r = await seatImageRebuilder.start(roster.filter((c) => known.has(c)));
      if (r.started) {
        audit.record('system.seat_images.rebuild', actorOf(req), { detail: { clis: r.state.clis } });
        const out: RebuildSeatImagesResponse = { started: true, rebuild: r.state };
        return reply.code(202).send(out);
      }
      const out: RebuildSeatImagesResponse = { started: false, reason: r.reason, rebuild: r.state };
      return reply.code(r.state?.running === true ? 409 : 503).send(out);
    },
  );

  // ── POST /system/restart and POST /system/cluster/install — Settings' system actions (settings design C4) ──
  // A person's, an admin's, audited, and optional: nothing on the default local start path needs either.
  const boundPort = (): number => {
    const bound = app.server.address();
    return bound !== null && typeof bound === 'object' ? bound.port : DEFAULT_DAEMON_PORT;
  };
  app.post(
    `${V}/system/restart`,
    { config: { manifest: { responseType: 'SystemRestartResponse', statusCodes: [202, 403, 409] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!isHumanOperator(actor) || !trustAtLeast(actor, 'admin')) return reply.code(403).send({ error: 'Only an admin person can restart the daemon' });
      const port = boundPort();
      const supervisor = (runtime.supervisor ?? detectSupervisor)(port);
      const request = runtime.requestRestart ?? restartHook.request;
      if (supervisor === null || request === null) {
        const out: SystemRestartResponse = { restarting: false, reason: manualRestartHelp(port, typeof adapter.dbPath === 'string' && adapter.dbPath !== '' && adapter.dbPath !== ':memory:' ? adapter.dbPath : null), supervisor: null };
        return reply.code(409).send(out);
      }
      // Not while the engine is mid-install or mid-rebuild, and not twice: checked and latched with NO await between them.
      if (restarting || setup.current()?.state === 'running' || clusterInstaller.current()?.running === true || seatImageRebuilder.current()?.running === true) {
        const out: SystemRestartResponse = { restarting: restarting, reason: restarting ? 'a restart is already under way' : 'a cluster install or seat image rebuild is running; restart when it has finished', supervisor };
        return reply.code(409).send(out);
      }
      restarting = true;
      // On disk before the answer: the daemon exits soon after, and a queued append could be lost with it.
      try {
        await audit.recordDurable('system.restart', actor, { detail: { supervisor } });
      } catch {
        audit.record('system.restart', actor, { detail: { supervisor } });
      }
      const out: SystemRestartResponse = { restarting: true, supervisor };
      // The answer leaves first; the graceful exit follows.
      reply.code(202).send(out);
      setTimeout(request, 250).unref?.();
      return reply;
    },
  );
  app.post(
    `${V}/system/cluster/install`,
    { config: { manifest: { requestType: 'ClusterInstallRequest', responseType: 'ClusterInstallResponse', statusCodes: [202, 400, 403, 409, 503] } } },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!isHumanOperator(actor) || !trustAtLeast(actor, 'admin')) return reply.code(403).send({ error: 'Only an admin person can install the cluster' });
      if (!(await seatTokenClear(req, reply, actor, seatProbe, setupDenied))) return reply;
      // A desktop daemon must never bypass its reviewed setup via the legacy installer.
      if (process.env['WICKED_SETUP_DESKTOP'] === '1' || process.env['WICKED_SETUP_KUBECONFIG']?.trim()) {
        await recordSetupRejection(req, 'legacy_desktop_install');
        return reply.code(409).send({ started: false, reason: 'Review this installation in Seats → Runtime.', install: null } satisfies ClusterInstallResponse);
      }
      if (setup.current()?.state === 'running') return reply.code(409).send({ started: false, reason: 'Runtime setup is running.', install: null } satisfies ClusterInstallResponse);
      const body = (req.body ?? {}) as { context?: unknown };
      if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'context')) return reply.code(400).send({ error: 'Invalid request body: only "context" is accepted' });
      const context = body.context === undefined ? RANCHER_CONTEXT : body.context;
      if (!validContext(context)) return reply.code(400).send({ error: 'Invalid request body: "context" is not a cluster context name' });
      if (!isContainerSeatFloor()) {
        const out: ClusterInstallResponse = { started: false, reason: 'seats run on the host floor: there is no cluster to install', install: null };
        return reply.code(503).send(out);
      }
      const db = typeof adapter.dbPath === 'string' && adapter.dbPath !== '' && adapter.dbPath !== ':memory:' ? adapter.dbPath : null;
      if (restarting) return reply.code(409).send({ started: false, reason: RESTARTING, install: clusterInstaller.current() } satisfies ClusterInstallResponse);
      if (seatImageRebuilder.current()?.running === true) return reply.code(409).send({ started: false, reason: 'a seat image rebuild is running; install when it has finished', install: clusterInstaller.current() } satisfies ClusterInstallResponse);
      // A throwaway recording daemon reaches the container runtime only for this one install, never for its other children (crew#2276).
      const installDocker = scratchInstallDockerHost();
      const r = await clusterInstaller.start(coreExe(), db !== null ? stateHomeOfDb(db) : null, context, installDocker !== null ? { DOCKER_HOST: installDocker } : undefined);
      if (r.started) {
        audit.record('system.cluster.install', actor, { detail: { context } });
        const out: ClusterInstallResponse = { started: true, install: r.state };
        return reply.code(202).send(out);
      }
      const out: ClusterInstallResponse = { started: false, reason: r.reason, install: r.state };
      return reply.code(r.busy ? 409 : 503).send(out);
    },
  );

  // ── GET /system — the Nerve Center snapshot (DES-SYSTEM-VIEW, api-types 0.136.0) ──
  // One derived, READ-ONLY answer: the CLIs with their 7-day record, every unfinished run with a
  // COMPUTED liveness, the infrastructure as real bounded probes, the governance instruments and
  // `attention[]`. Every probe runs per request (no cached "ok"); only the 7-day fold over the run
  // store is kept for SYSTEM_STATS_TTL_MS, with its `asOf`. The whole answer is held to
  // SYSTEM_BUDGET_MS: a part that does not settle in time reads `unknown` (or `null`) with why.
  const weekFoldCache = new WeekFoldCache();
  const runCosts = new RunCostCache();

  let toReviewCache: { at: number; value: number | null } | null = null;
  /** One stat of a run's durable event log: read before the 7-day fold, so the fold can never eat
   *  the time a liveness verdict needs. */
  const EVIDENCE_TIMEOUT_MS = 1_000;
  const systemExec: SystemExecLike =
    runtime.systemExec ?? ((file, args, opts) => execCapped(file, args, opts));
  app.get(
    `${V}/system`,
    { config: { manifest: { responseType: 'SystemSnapshot', statusCodes: [200] } } },
    async (req) => {
      const startedAt = Date.now();
      const deadline = startedAt + SYSTEM_BUDGET_MS - 500;
      const left = (): number => Math.max(0, deadline - Date.now());
      const dbPath = typeof adapter.dbPath === 'string' && adapter.dbPath !== '' && adapter.dbPath !== ':memory:' ? adapter.dbPath : null;
      const stateHome = dbPath !== null ? stateHomeOfDb(dbPath) : null;
      const containerFloor = isContainerSeatFloor();
      const roster = (() => {
        try {
          return markOptIn(rosterWithStanding()) as unknown as RosterSeatLike[];
        } catch {
          return [] as RosterSeatLike[];
        }
      })();

      // Reads the folds and the run list depend on, each bounded.
      // The snoozes in force (studio#1416): a read that fails or runs late holds nothing back.
      const snoozesP = settleWithin(() => deskSnoozes.list(), PROBE_TIMEOUT_MS);
      const viewsP = settleWithin(async () => {
        const detail = (await adapter.sessionsDetail()).filter((v) => !runHiddenFrom(req, v.session.id));
        await backfillEndedAt(detail);
        return detail.map(decorateRun);
      }, PROBE_TIMEOUT_MS);
      const settingsP = settleWithin(() => Promise.resolve(adapter.getSettings()), PROBE_TIMEOUT_MS);
      const gatesP = settleWithin(
        async () => (typeof adapter.interactionRequests === 'function' ? await adapter.interactionRequests(undefined, 'open') : null),
        PROBE_TIMEOUT_MS,
      );
      const diagP = settleWithin(() => diagnosticsNow(), PROBE_TIMEOUT_MS);
      const pingP = settleWithin(() => enginePing(), PROBE_TIMEOUT_MS);
      const rulesP = settleWithin(async () => {
        if (typeof adapter.listConformanceRules !== 'function') return null;
        const rules = await adapter.listConformanceRules();
        return rules.filter((r) => (r as { retired?: unknown }).retired !== true).length;
      }, PROBE_TIMEOUT_MS);
      // Pending proposals: "N to review", never in the needs-you number (no run waits on them).
      // Kept for SYSTEM_STATS_TTL_MS: a skin polls /system, and each read would spawn the estate client.
      const toReviewP = settleWithin(async () => {
        if (toReviewCache !== null && Date.now() - toReviewCache.at < SYSTEM_STATS_TTL_MS) return toReviewCache.value;
        const got = (await estateTool('proposal.list', { state: 'pending' })) as { proposals?: unknown[] } | null;
        const value = Array.isArray(got?.proposals) ? got.proposals.length : null;
        if (value !== null) toReviewCache = { at: Date.now(), value }; // a failed read is never kept
        return value;
      }, PROBE_TIMEOUT_MS);
      // The registered repositories' folders (repo_folder_missing): a missing one is a fixable item.
      const reposP = settleWithin(() => adapter.listRepos(), PROBE_TIMEOUT_MS);
      const gatesByYouP = settleWithin(async () => {
        const since = Date.now() - SYSTEM_STATS_DAYS * 86_400_000;
        const entries = await audit.readAll({ action: 'gate.decided', since });
        return entries.filter((e) => e.actor?.kind === 'human').length;
      }, PROBE_TIMEOUT_MS);

      // The infra probes, all at once.
      const interactiveRoots = [...new Set([defaultInteractiveRoot(stateHome ?? undefined), ...interactiveBridges.keys()])];
      const watch = runtime.watchRegistry?.() ?? null;
      const watchHealth = watch !== null ? (() => { try { return watch.health(); } catch { return null; } })() : null;
      // The broker probe refreshes each container seat's sign-in: the seat images row reads which CLIs
      // are signed in only after it, as the CLI cards do.
      const brokerP = probeBroker({
        containerFloor,
        clis: roster.map((r) => r.key).filter((k) => isContainerLoginCli(k)),
        status: (cli) => containerStatus.refreshFresh(cli),
      });
      // The cluster and the gateway (a Deployment in the daemon's namespace) from one read.
      const clusterStarted = Date.now();
      // Bounded by what is left of the snapshot's budget too (a slow start must not push it past 8 s):
      // the assembly after the infra probes keeps about 1.5 s.
      const clusterP = (containerFloor ? clusterReader.read(Math.min(CLUSTER_TIMEOUT_MS, left() - 1_500)) : Promise.resolve(null))
        .then((read) => clusterRows(read, containerFloor, clusterStarted, clusterReader.engine()));
      const infraP = Promise.all([
        clusterP.then((rows) => rows.gateway),
        brokerP,
        probeInteractive({
          roots: interactiveRoots,
          readLock: (root) => readBridgeLockAsync(root),
          health: async (url, timeoutMs) => (await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })).status,
        }),
        probeEstate({ memoryStore: memoryStoreInfo(), call: estateReadonlyCall(resolveMemoryDbPath()) }),
        probeBus({
          unavailable: (adapter.busUnavailable as { reason?: unknown } | undefined) ?? null,
          seamsOff: adapter.busSeamsOff ?? null,
          dbPath: typeof adapter.busDbPath === 'string' && adapter.busDbPath !== '' ? adapter.busDbPath : null,
          watchBus: (watchHealth?.sources.bus as 'up' | 'down' | 'degraded' | undefined) ?? null,
          tailLagMs: watchHealth?.tail_lag_ms ?? null,
        }),
        probeVault({ vault: adapter.vaultBin != null ? vaultDiagnostics(adapter.vaultBin) : null, exec: systemExec,
          scratchParent: `${stateHome ?? crewStateHome()}-system-probe` }),
        diskRow(stateHome, undefined, undefined, undefined, stateHome === null ? null : (deadline) => diskStoresCache.get(stateHome, deadline)),
        probeSeatImages({
          containerFloor,
          clis: rosterSeatClis(),
          // A CLI none of whose seats is signed in needs no image yet, read after the broker's refresh;
          // a CLI with any signed-in seat (`claude#2`) keeps its image.
          idle: async () => {
            await brokerP;
            return idleClis(rosterSeatsNow());
          },
          status: seatImageStatus,
          rebuild: () => seatImageRebuilder.current(),
        }),
        clusterP.then((rows) => {
          const install = clusterInstaller.current();
          return install === null ? rows.cluster : { ...rows.cluster, details: { ...(rows.cluster.details as Record<string, unknown>), install } };
        }),
        // crew#1527: whether a pull request can be opened — the setup steps' answer, through the same bounded reader.
        (async () => {
          const started = Date.now();
          return deliveryRow(await readDeliveryReadiness(() => Promise.resolve(adapter.getSettings())), started, infraRow);
        })(),
      ]);

      const [views, settings, openGates, diag, ping, rules, gatesByYou, infraProbed, reposRead] = await Promise.all([
        viewsP, settingsP, gatesP, diagP, pingP, rulesP, gatesByYouP, infraP, reposP,
      ]);
      // The broker probe refreshed each container seat's sign-in reading: the CLI cards read the
      // roster AFTER it, so one snapshot never says "broker: signed in" beside "claude: signed out".
      const rosterNow = (() => {
        try {
          return markOptIn(rosterWithStanding()) as unknown as RosterSeatLike[];
        } catch {
          return roster;
        }
      })();
      const allViews = views.kind === 'ok' ? views.value : [];

      // runs[] with computed liveness.
      const { quietAfterMs, stallAfterMs } = livenessThresholds(
        settings.kind === 'ok' ? (settings.value as { workerStallMinutes?: number } | null)?.workerStallMinutes : undefined,
      );
      const openByRun = new Map<string, OpenGateLike>();
      const openingOf = (gateSeq: number | undefined): { gateSeq?: number } => (gateSeq !== undefined ? { gateSeq } : {});
      if (openGates.kind === 'ok' && openGates.value !== null) {
        const at = (r: { created_at?: unknown }): number => new Date(r.created_at as string | number).getTime() || 0;
        for (const r of [...openGates.value].sort((a, b) => at(a) - at(b))) {
          const arrived = at(r);
          openByRun.set(r.session_id, {
            interactionId: r.id,
            ord: r.ord,
            kind: r.gate_kind ?? (r.kind === 'elicitation' ? 'question' : null),
            prompt: r.prompt.slice(0, 280),
            receivedAt: arrived > 0 ? new Date(arrived).toISOString() : (gateCache.get(r.session_id)?.receivedAt ?? null),
            // This row's own opening only: a cached frame's number beside an unnumbered row could be another opening.
            ...openingOf(gateSeqOf(r['gate_seq'])),
          });
        }
      }
      const now = Date.now();
      const live = unfinished(allViews);
      // The model gateway reads down on the container floor: every seat step in flight is held by it (needs.ts says the same).
      const gatewayRow = infraProbed.find((r) => r.key === 'gateway');
      const gatewayDown = containerFloor && gatewayRow?.state === 'down' ? gatewayRow.reason : null;
      const evidenceOf = async (id: string): Promise<RunEvidence | null> => {
        let best: RunEvidence | null = null;
        const relay = runtime.runEvidence?.(id);
        if (relay !== undefined) best = { at: relay.at, source: relay.source };
        // crew#1501: the run's log file is touched by heartbeats too, so its mtime proves nothing once
        // the watchdog has the run on its clock; it stands in only before the first sweep saw the run.
        const clock = runtime.runClockStart?.(id);
        if (best === null && clock !== undefined) best = { at: clock, source: 'relay' };
        if (best === null && dbPath !== null) {
          const st = await settleWithin(() => fsp.stat(join(eventsDirOf(dbPath), `${id}.ndjson`)), EVIDENCE_TIMEOUT_MS);
          if (st.kind === 'ok' && st.value.mtimeMs > 0) best = { at: Math.floor(st.value.mtimeMs), source: 'event_log' };
        }
        return best;
      };
      const runPairs = await Promise.all(
        live.map(async (view) => {
          const cached = gateCache.get(view.session.id);
          const gate =
            openByRun.get(view.session.id) ??
            (view.session.status === 'awaiting_human' && cached !== undefined
              ? { interactionId: null, ord: cached.ord, kind: (cached as { gateKind?: string }).gateKind ?? null, prompt: cached.prompt.slice(0, 280), receivedAt: cached.receivedAt, ...openingOf(cached.gateSeq) }
              : null);
          const run = runLiveness({ view, now, evidence: await evidenceOf(view.session.id), gate: view.session.status === 'awaiting_human' ? gate : null, quietAfterMs, stallAfterMs, reconnecting: runtime.runReconnecting?.(view.session.id) ?? null, gatewayDown: runtime.runEvaluating?.(view.session.id) === true ? null : gatewayDown });
          return { view, run };
        }),
      );
      // The 7-day fold: cached briefly, never waited on past the budget.
      const readEvents = async (id: string): Promise<readonly RecordedEvent[] | null> => {
        const engine = await adapter.runEvents(id);
        if (engine === null) return null;
        const daemon = runtime.stallFrames?.(id) ?? [];
        return daemon.length === 0 ? engine : [...engine, ...(daemon as unknown as RecordedEvent[])];
      };
      // One fold is shared by every reader, so it counts no private chat run: the totals must not depend on who asks first.
      const weekViews = allViews.filter((v) => !plainChatRunHidden(chatRunPrivacy, v.session.id, undefined));
      const week =
        views.kind === 'ok' && typeof adapter.runEvents === 'function'
          ? await settleWithin(() => weekFoldCache.get(() => readWeek(weekViews, readEvents, { days: SYSTEM_STATS_DAYS, now: Date.now() })), left())
          : null;
      const weekFold = week?.kind === 'ok' ? week.value : null;
      const weekNote =
        views.kind !== 'ok'
          ? `the engine did not list its runs within ${PROBE_TIMEOUT_MS / 1000} s`
          : week === null
            ? 'the run store has no event-log read binding on this engine'
            : week.kind === 'timeout'
              ? weekFoldPendingNote(weekFoldCache.lastFailure())
              : week.kind === 'error'
                ? `the 7-day fold failed: ${week.error}`
                : weekFold === null
                  ? 'the run store has no event-log read binding on this engine'
                  : undefined;

      // Diagnostics blocks, for the rows that carry them.
      const d = diag.kind === 'ok' ? diag.value : null;
      const seatGov = d?.seatGovernance.seats ?? [];
      const clis = buildClis({
        roster: rosterNow,
        acp: (d?.acp.byCli ?? {}) as Record<string, AcpCliDiagnostics>,
        seatGovernance: seatGov as unknown as DiagnosticsSeatGovernanceEntry[],
        containerFloor,
        hostBoundary: d?.seatGovernance.hostBoundary ?? hostSandboxLauncher(),
        week: weekFold,
        ...(weekNote !== undefined ? { weekNote } : {}),
      });

      const runs = sortRuns(runPairs.map((p) => p.run));
      const gaps = judgeGaps(runPairs, clis);

      // infra[]: the daemon row first (it answers this request; the engine's ping says if it is free).
      const daemonStarted = Date.now() - Math.max(views.ms, ping.ms);
      const pingWord = ping.kind === 'ok' ? ping.value : ping.kind === 'timeout' ? 'no answer' : `error: ${ping.error}`;
      const daemonDetails: Record<string, unknown> = {
        version: PKG_VERSION,
        ping: pingWord,
        warnings: healthWarningsOf(runtime.stateHome !== undefined ? (d?.stateHome ?? null) : null, runtime.skills?.reportedBaseSkill() ?? null),
        ...(d !== null ? { components: d.components, daemon: d.daemon, recentErrors: d.recentErrors } : {}),
      };
      const daemonRow =
        views.kind !== 'ok'
          ? infraRow('daemon', 'degraded', `serving, but the engine did not list its runs (${views.kind === 'timeout' ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s` : views.error}): runs[] and the CLI stats are incomplete`, 'Re-check; if the engine stays busy, a large launch may be planning.', daemonStarted, daemonDetails, PROBE_TIMEOUT_MS)
          : ping.kind === 'ok' && ping.value === ENGINE_BUSY_PING
            ? infraRow('daemon', 'degraded', 'serving; the engine is busy (its ping did not answer within 1 s)', 'Re-check in a minute; a large launch may be planning.', daemonStarted, daemonDetails)
            : ping.kind !== 'ok'
              ? infraRow('daemon', 'unknown', `serving; the engine ping gave ${pingWord}`, 'Re-check.', daemonStarted, daemonDetails, PROBE_TIMEOUT_MS)
              : infraRow('daemon', 'ok', `serving crew ${PKG_VERSION}; engine ping ${ping.value}`, null, daemonStarted, daemonDetails);
      const storesRow =
        d === null
          ? infraRow('stores', 'unknown', `diagnostics did not answer within ${PROBE_TIMEOUT_MS / 1000} s`, 'Re-check.', startedAt, {}, PROBE_TIMEOUT_MS)
          : dbPath === null
            ? infraRow('stores', 'unknown', 'this route set has no core store', null, startedAt, { stores: d.stores })
            : infraRow('stores', 'ok', `${d.stores.length} store file(s), ${Math.round(d.stores.reduce((a, s) => a + s.bytes, 0) / 2 ** 20)} MiB`, null, startedAt, { stores: d.stores });
      const floorWord = containerFloor ? 'container' : isHostSeatFloor() ? 'host' : 'unset';
      const roleFindings = d?.seatGovernance.roleFindings ?? [];
      const seatFloorRow = d === null
        ? infraRow('seat_floor', 'unknown', `diagnostics did not answer (${diag.kind === 'timeout' ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s` : diag.kind === 'error' ? diag.error : ''})`, 'Re-check.', startedAt, { floor: floorWord }, PROBE_TIMEOUT_MS)
        : infraRow(
        'seat_floor',
        floorWord === 'host' && (d?.seatGovernance.hostBoundary ?? null) === null ? 'degraded' : roleFindings.length > 0 ? 'degraded' : 'ok',
        floorWord === 'container'
          ? 'container floor: governed seats run in hardened containers'
          : floorWord === 'host'
            ? (d?.seatGovernance.hostBoundary ?? null) === null
              ? 'interim host floor, and no OS launcher (sandbox-exec / bwrap) on PATH: floor seats run advisory'
              : `interim host floor, bounded by ${d?.seatGovernance.hostBoundary}`
            : 'no seat floor chosen',
        roleFindings.length > 0 ? (roleFindings[0]?.message ?? 'see the role findings') : 'Install the OS launcher, or run the container floor.',
        startedAt,
        { floor: floorWord, rosterFile: d?.seatGovernance.rosterFile ?? null, hostBoundary: d?.seatGovernance.hostBoundary ?? null, roleFindings },
      );
      const infra: SystemInfraRow[] = [
        daemonRow,
        ...infraProbed.slice(0, 6),
        d !== null ? skillsRow(d.skills as unknown as Parameters<typeof skillsRow>[0]) : infraRow('skills', 'unknown', 'diagnostics did not answer in time', 'Re-check.', startedAt),
        stateHomeRow(d === null ? null : (d.stateHome ?? null) as Parameters<typeof stateHomeRow>[0]),
        storesRow,
        seatFloorRow,
        infraProbed[8] as SystemInfraRow,
        infraProbed[7] as SystemInfraRow,
        reposRow(reposRead),
        infraProbed[9] as SystemInfraRow,
        infraProbed[6] as SystemInfraRow,
        loadRow(),
      ];

      const governance = buildGovernance({
        governance: (d?.governance ?? null) as GovernanceInput['governance'],
        ...(d === null ? { governanceNote: `diagnostics did not answer (${diag.kind === 'timeout' ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s` : diag.kind === 'error' ? diag.error : ''})` } : {}),
        skillsFindings: (d?.skills.findings ?? []) as GovernanceInput['skillsFindings'],
        decisions: d?.decisions ?? null,
        clis,
        judgeGapCount: gaps.length,
        week: weekFold,
        ...(weekNote !== undefined ? { weekNote } : {}),
        gatesByYou: gatesByYou.kind === 'ok' ? gatesByYou.value : null,
        steeringRules: rules.kind === 'ok' ? rules.value : null,
        ...(rules.kind === 'ok' && rules.value === null ? { steeringNote: 'this engine cannot list steering rules' } : rules.kind === 'timeout' ? { steeringNote: `the rule store did not answer within ${PROBE_TIMEOUT_MS / 1000} s` } : rules.kind === 'error' ? { steeringNote: `the rule store could not be read: ${rules.error}` } : {}),
      });
      // The one "needs you" rule (needs.ts): root causes ranked by impact, plus the unresolved work
      // and what it cost. Per-run cost is read from the run's own log, cached, never waited on past
      // the budget (an unread run's cost reads unknown and the next read has it).
      const first = buildNeeds({
        now,
        views: allViews,
        runs,
        infra,
        clis,
        gaps,
        infraHoldsLive: (key) => (key === 'gateway' || key === 'broker' || key === 'cluster' ? containerFloor : key === 'skills' || key === 'state_home' || key === 'disk' || key === 'daemon'),
        costOf: (id) => runCosts.get(id),
        engine: clusterReader.engine(),
      });
      if (typeof adapter.runEvents === 'function' && first.unresolved.length > 0) {
        const byId = new Map(allViews.map((v) => [v.session.id, v]));
        await settleWithin(
          () =>
            runCosts.fill(
              first.unresolved.map((u) => {
                const s = byId.get(u.runId)?.session;
                return { id: u.runId, final: ['failed', 'completed', 'cancelled'].includes(s?.status ?? ''), stamp: `${s?.status ?? ''}:${s?.ended_at ?? ''}` };
              }),
              (id) => adapter.runEvents!(id) as Promise<ReadonlyArray<{ type?: unknown; [k: string]: unknown }> | null>,
            ),
          Math.min(left(), 2_000),
        );
      }
      const needs = buildNeeds({
        now,
        views: allViews,
        runs,
        infra,
        clis,
        gaps,
        infraHoldsLive: (key) => (key === 'gateway' || key === 'broker' || key === 'cluster' ? containerFloor : key === 'skills' || key === 'state_home' || key === 'disk' || key === 'daemon'),
        costOf: (id) => runCosts.get(id),
        engine: clusterReader.engine(),
      });
      const toReview = await toReviewP;
      const snoozes = await snoozesP;
      const held = holdSnoozed(needs.attention, snoozes.kind === 'ok' ? snoozes.value : [], Date.now());
      // A run list that could not be read never reads green: the daemon row (degraded, "did not list
      // its runs") is in attention as a slowdown, and the level stays at least yellow.
      return assembleSnapshot({
        startedAt,
        clis,
        runs,
        infra,
        governance,
        attention: held.attention,
        snoozed: held.snoozed,
        unresolved: needs.unresolved,
        unresolvedSpend: needs.unresolvedSpend,
        toReview: toReview.kind === 'ok' ? toReview.value : null,
      });
    },
  );

  // DES-CHAT-ARTIFACTS-001 §5.2 (A3): a create's `chat_id` + `proposal_id` counts only through the caller's accepted record.
  const proposalGrant = (chatId: string, pid: string, actorId: string) => (CHAT_ID.test(chatId) ? chatProposals.grantFor(chatId, pid, actorId) : null);
  registerInteractiveProxy(app, adapter, {
    allowLocalFilePicker: security.authMode === 'off',
    settings: projectSettings,
    pool: interactiveBridges,
    ...(runtime.docGrounding !== undefined ? { grounding: runtime.docGrounding } : {}),
    // crew#631: supply the standing roster so doc/demo creates can refuse an unavailable seat.
    roster: () => rosterWithStanding(),
    proposalGrant,
    actorOf: (req) => actorOf(req).id,
    callerOf: actorOf,
    log: (m) => app.log.warn(m),
  });
  const sourceDecisionLedger = runtime.decisionLedger;
  const proposalPacketDeps: import('../interactive/source-packet.js').PacketDeps = {
    runs: async (chatId) => (await chatContextDeps.runs()).filter((v) => !runHiddenFromChat(v.session.id, chatId)),
    ...(sourceDecisionLedger !== undefined ? { decision: (id: string) => {
      try {
        return sourceDecisionLedger.view(id);
      } catch {
        return null;
      }
    } } : {}),
    brief: (view) => buildRunBrief(view, { workOutput: chatContextDeps.workOutput, ...(chatContextDeps.acceptanceLine !== undefined ? { acceptanceLine: chatContextDeps.acceptanceLine } : {}) }),
    docsRoot: chatContextDeps.docsRoot,
    attachment: (chatId, id) => {
      const hit = chatAttachments.resolve(chatId, [id])[0];
      return hit === undefined ? null : { name: hit.name, path: hit.path };
    },
    // The exact brief a turn was given, from the live chat's scratch root, beneath it (no link followed), only when
    // its bytes still hash to what the turn recorded (A1's binding). Gone after the chat ends or the daemon restarts.
    contextBrief: (chatId, relPath, sha) => {
      const cwd = chatScopes.get(chatId)?.cwd;
      if (cwd === undefined) return null;
      try {
        const data = readBeneath(realpathSync(cwd), relPath, BRIEF_COPY_MAX).data;
        return sha256Hex(data) === sha ? data : null;
      } catch {
        return null;
      }
    },
  };
  // A3: the real `create` launcher (§4.3 steps 2-3): one document and one run per proposal identity.
  if (realRefine) {
    // A5 (DES §6): the refine launcher — the attempt on the document's binding, then the chat seam's bound refine with the
    // derived run id and the card's two helpers; crew's landing guard and the head's CAS decide what lands.
    proposalLaunchers.register('refine', new RefineLauncher({
      bindings: runtime.docBindings!,
      runExists: async (runId) => (await adapter.sessions()).includes(runId),
      docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
      launchBound: runtime.launchBoundRefine!,
      packetDeps: proposalPacketDeps,
      chatIdOf: (chatId, instance) => (chatHistory === null ? chatId : chatHistory.idOfInstance(chatId, instance)),
      ...(runtime.fenceBoundDraft !== undefined ? { fence: runtime.fenceBoundDraft } : {}),
      records: (chatId) => chatHistory?.messages(chatId) ?? chatTranscripts?.read(chatId) ?? [],
      instanceOf: (chatId) => chatHistory?.stateOf(chatId)?.instance ?? null,
      clisJsonFor: (seats, check) => oneSeatClisJson(rosterWithStanding() as SeatRecord[], seats, check),
      recordAuthorModel: (runId, seat, model) => authorModelsOnDisk.record(runId, seat, model),
      log: (m) => app.log.warn(m),
    }));
  }
  if (realCreate) {
    const bindings = runtime.docBindings!;
    proposalLaunchers.register('create', new CreateLauncher({
      bindings,
      runExists: async (runId) => (await adapter.sessions()).includes(runId),
      docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
      createDoc: (projectId, body, actorId) =>
        createDocInProcess(adapter, {
          settings: projectSettings,
          pool: interactiveBridges,
          ...(runtime.docGrounding !== undefined ? { grounding: runtime.docGrounding } : {}),
          roster: () => rosterWithStanding(),
          proposalGrant,
          log: (m) => app.log.warn(m),
        }, projectId, body, actorId),
      launchBound: runtime.launchBoundDraft!,
      ...(runtime.fenceBoundDraft !== undefined ? { fence: runtime.fenceBoundDraft } : {}),
      ...(runtime.readBoundDraft !== undefined ? { readPriorDraft: runtime.readBoundDraft } : {}),
      records: (chatId) => chatHistory?.messages(chatId) ?? chatTranscripts?.read(chatId) ?? [],
      instanceOf: (chatId) => chatHistory?.stateOf(chatId)?.instance ?? null,
      chatIdOf: (chatId, instance) => (chatHistory === null ? chatId : chatHistory.idOfInstance(chatId, instance)),
      repos: async () => (await adapter.listRepos()).map((r) => ({ id: r.id, name: typeof r.name === 'string' && r.name.trim() !== '' ? r.name.trim() : basename(r.root_path), rootPath: r.root_path })),
      graphFor: async (projectId, chatId) => {
        if (projectId === null) return chatScopes.engineOf(chatId)?.codeGraphDb ?? null;
        const decision = await resolveProjectGraphBinding(adapter, projectId, undefined).catch(() => ({ binding: null }));
        return decision.binding?.dbPath ?? null;
      },
      clisJsonFor: (seats, check) => oneSeatClisJson(rosterWithStanding() as SeatRecord[], seats, check),
      recordAuthorModel: (runId, seat, model) => authorModelsOnDisk.record(runId, seat, model),
      styleOf: (entry) => {
        const seed = CATALOG_SEEDS.find((c) => c.id === entry);
        return seed !== undefined && seed.launch.kind === 'document' ? seed.launch.style : 'web';
      },
      packetDeps: proposalPacketDeps,
      log: (m) => app.log.warn(m),
    }));
  }

  // ── Governed doc delete (crew#338) — the one door that changes BOTH stores ──
  // `DELETE /projects/:id/interactive/docs/:doc` retires the doc on the bridge AND drops crew's
  // handoff-ledger rows for it (the draft leg keys by document id, so a stale row claims the
  // name forever — studio#119's ghost). One static segment more specific than the proxy's
  // wildcard, so the proxy stays pure transport for everything else.
  registerInteractiveDocDelete(app, adapter, {
    admitDocument: (ref, fn) => chatProposals.admitDocument(ref, fn),
    settings: projectSettings,
    pool: interactiveBridges,
    audit,
    actorOf,
    // The inert default mirrors AuditLog.noop(): a directly-driven route set must never sweep
    // the operator's real ~/.wicked-crew ledgers. The real sweep always arrives from
    // `createServer`.
    dropDocLedgerRows: runtime.dropDocLedgerRows ?? (() => ({ ok: true, removed_keys: [] })),
    // A3: a document a chat proposal is still drafting (or landing) is not retired under it.
    busyReason: (projectId, doc) => {
      const pending = runtime.docBindings?.busy(`${projectId === 'default' ? UNFILED_MOUNT : projectId}/${doc}`) ?? null;
      return pending !== null && (pending.launchingAt !== undefined || pending.launchedAt !== undefined || pending.emittedAt !== undefined)
        ? `a chat proposal is still drafting this document (run ${pending.runId.slice(0, 8)}); wait for it to land, or stop that run first`
        : null;
    },
    log: (m) => app.log.warn(m),
  });

  // ── A demo run's video as an editable document (the video editor re-cuts it through E1's per-doc API) ──
  registerDemoDocumentRoute(app, adapter, { bridgeFor: bridgeCallFor });

  // ── Project-attributed docs list (crew#472) ──
  // `GET /projects/:id/interactive/api/docs` relays the bridge's list and stamps each row with
  // the mount's `projectId` — the attribution the bridge cannot know. Same static-over-wildcard
  // discipline as the delete: only this GET leaves the proxy, `POST /api/docs` still streams.
  registerInteractiveDocList(app, adapter, {
    settings: projectSettings,
    pool: interactiveBridges,
    // crew#512: the rows carry the grounding the draft seam recorded beside each doc.
    ...(runtime.docGrounding !== undefined ? { groundingStore: runtime.docGrounding } : {}),
    log: (m) => app.log.warn(m),
  });

  // EP-C2: the ONE checks read of a document — the reviewers' recorded verdicts, read-only.
  registerInteractiveDocChecks(app, adapter, {
    reviewsDir: runtime.docReviewsDir ?? (() => join(crewStateHome(), 'interactive-edits', REVIEWS_DIRNAME)),
    ...(runtime.docLandings !== undefined ? { landings: runtime.docLandings } : {}),
    docsRoot: (projectId) => projectDocsRoot(adapter, projectSettings, projectId),
    log: (m) => app.log.warn(m),
  });

  // `GET /search` (api-types 0.127.0): one query over every major entity. The index is read lazily,
  // on the first search, and kept current from the frames (`search.ingest`, wired in createServer)
  // and from this daemon's own writes (search-routes.ts).
  const search = new SearchService({
    sessionsDetail: () => adapter.sessionsDetail(),
    workOutput: (unitId) => adapter.workOutput(unitId),
    projectList: () => adapter.projectList(),
    // crew#1744: the repo search indexes each repo's remote, so it reads the same `git_url` GET /repos shows.
    listRepos: () => repoOrigins.list(() => adapter.listRepos()),
    listRules: () => adapter.listConformanceRules(),
    projectOf: (id) => projects.index.projectOf(id),
    runFacts: runTimingIndex,
    ...(chatTranscripts !== undefined ? { chatsDir: () => chatTranscripts.directory } : {}),
    ...(security.authMode === 'required' ? { chatInstance: (id: string) => chatHistory?.stateOf(id)?.instance ?? null } : {}),
    memories: async () => {
      const raw = await estateTool('memory.list', {});
      const items = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['items'] : undefined;
      if (!Array.isArray(items)) throw new EstateMcpError('memory.list returned an unexpected shape');
      return items.map(shapeMemoryItem);
    },
    docs: async () => (await listInteractiveDocs({
      adapter,
      settings: projectSettings,
      docRuns,
      ...(runtime.docGrounding !== undefined ? { groundingStore: runtime.docGrounding } : {}),
    })).docs,
    log: (m) => app.log.warn(m),
  });
  // Owner-only chats: a chat is found by its opener only, and so is the run a plain chat launched (and its unit outputs).
  registerSearchRoutes(app, search, (req, target) => {
    const t = (typeof target === 'object' && target !== null ? target : {}) as { kind?: string; run_id?: string; chat_id?: string | null };
    if (t.kind === 'run' || t.kind === 'unit') return typeof t.run_id !== 'string' || !runHiddenFrom(req, t.run_id);
    if (t.kind === 'chat') {
      if (security.authMode !== 'required') return true;
      return typeof t.chat_id === 'string' && search.currentChatHit(t.chat_id, t)
        && !chatHiddenFrom(chatRunPrivacy, t.chat_id, actorOf(req).id);
    }
    return true;
  });

  const runEvalsPrepare = async (input: LaunchRunInput, scope: RunEvalsScope = { project: null }): Promise<void> => {
    await prepareRunEvalsLaunch(
      input,
      () => runAndRecord(defaultEvalDeps, { project: scope.project, baseline: false, ...(scope.suites !== undefined ? { suites: scope.suites } : {}), id: randomUUID(), now: new Date() }),
      runtime.evalRunsDir,
      scope,
    );
  };
  return { exclusive: decideExclusively, decideGate, decisions, chatRecorder, considerations, search, decorateRun, runEvalsPrepare, chatProposals, proposalLaunchers };
}
