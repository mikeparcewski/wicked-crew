/**
 * THE `create` LAUNCHER OF A CHAT PROPOSAL (DES-CHAT-ARTIFACTS-001 §4.3 steps 2-3, §5.2; slice A3).
 *
 * Registered on A2's {@link LaunchOnceRegistry}: `launchOnce` holds the run id's lock, asks {@link find}, and calls
 * {@link launch} only when the engine has no such run. `launch` makes exactly one document and one run, whatever was
 * lost before it:
 *
 *  1. the document's binding and this attempt are recorded first (`doc-binding.ts`), so the bus trigger of the
 *     document knows it is a chat's and hands it back to `launchOnce` instead of launching a random-id draft;
 *  2. the document is looked up by its derived name in its mount, and created only if it is missing, by crew itself,
 *     through the proxy's own create path with `chat_id` + `proposal_id` (so the Unfiled-repository exception goes
 *     through the accepted record, §5.2). A 409 from a create that raced is adoption, not failure;
 *  3. the source packet is built from the stored resolution and the chat's records, joins the document's canonical
 *     packet, and the draft is launched with the DERIVED run id as its `sessionId` (never a random one).
 *
 * So a double click, a lost response, two tabs, a crash between launch and record, and a crash between create and
 * draft launch all end with one document and one run. A launch that fails leaves the attempt recorded with no run:
 * the card shows "Interrupted · Go again", which resumes the same identity.
 */

import type { ArtifactProposal, ChatTranscriptRecord, ProposalIdentity, SessionView } from '../core/types.js';
import { parseArtifactRef, UNFILED_MOUNT } from '../api/chat-context.js';
import { LaunchRefusal, foldProposals, type ProposalDispatch, type ProposalDispatcher } from '../api/chat-proposals.js';
import { draftPresetFor } from '../workflow-catalog/build-v2.js';
import { DEFAULT_PROJECT_ID } from '../projects/default-project.js';
import { realpathSync } from 'node:fs';

import { readBeneath } from '../api/beneath.js';
import { INTERACTIVE_CHAT_WORKFLOW, readDocHead } from './chat-events.js';
import type { BoundRepo, DocBinding, DocBindingAttempt, DocBindingStore } from './doc-binding.js';
import type { BoundDraft, BoundOutcome, InteractiveDraftSubscription } from './draft-events.js';
import { buildSourcePacket, packetCutoff, PACKET_FILE_MAX_BYTES, type PacketDeps, type SourcePacket } from './source-packet.js';

export interface CreateLauncherDeps {
  bindings: DocBindingStore;
  /** Whether the engine knows this run id. */
  runExists(runId: string): Promise<boolean>;
  /** The docs root of a route project (`default` = Unfiled); `null` = no such project. */
  docsRoot(projectId: string): Promise<string | null>;
  /** Crew's in-process create through the proxy's own path (`createDocInProcess`). */
  createDoc(projectId: string, body: Record<string, unknown>, actorId: string): Promise<{ status: number; body: unknown }>;
  /** The draft seam's proposal-bound launch; `null` when the seam is not armed (nothing can draft). */
  launchBound: ((spec: BoundDraft) => Promise<void>) | null;
  /** Remove earlier attempts' folders of the document before this attempt reads its base (`fenceBound`). */
  fence?: (documentId: string, runIds: readonly string[], mount: string) => void;
  readPriorDraft?: InteractiveDraftSubscription['readBoundDraft'];
  /** The chat's records (live transcript or kept history). */
  records(chatId: string): ChatTranscriptRecord[];
  /** The chat's instance now (its history nonce), or `null`. */
  instanceOf(chatId: string): string | null;
  /** The id a chat instance is kept under now: its own id, or the archive id a reuse of the id moved it to; `null` when
   *  it is gone. A binding reads its chat through this, never another person's chat that reused the id. */
  chatIdOf(chatId: string, instance: string | null): string | null;
  /** Registered repositories by id (for their roots). */
  repos(): Promise<Array<{ id: string; name: string; rootPath: string }>>;
  /** The code graph a document in this mount gets: the project's, else the chat's own scope graph. */
  graphFor(projectId: string | null, chatId: string): Promise<string | null>;
  /** The launch roster of two seats, as `clisJson`; `null` when either can no longer work. */
  clisJsonFor(seats: readonly string[], check?: NonNullable<ArtifactProposal['helpers']>['check']): string | null;
  /** A ONE-seat card pins its writer to a model: crew records it so the later review can show both ids. */
  recordAuthorModel?(runId: string, seat: string, model: string): void;
  /** The style of a catalog entry (`launch.style`). */
  styleOf(entry: string | null): string;
  packetDeps: PacketDeps;
  log?: (msg: string) => void;
}

/** Every source the card promised must reach the run. Partial chat notes still keep their token. */
export function refuseLostSources(resolution: ArtifactProposal, packet: SourcePacket): void {
  const promised = new Set([
    ...resolution.sources.filter((s) => s.status === 'ok').map((s) => s.token),
    ...(resolution.sentence?.tokens.flatMap((t) => t.kind === 'documents' ? (t.documents ?? []).filter((s) => s.status === 'ok').map((s) => s.token) : []) ?? []),
  ]);
  const lost = packet.struck.filter((s) => promised.has(s.token) && packet.tokens[s.token] === undefined);
  if (lost.length === 0) return;
  const overCap = lost.some((s) => /(?:too large|(?:over|pass) \d+ KB)/i.test(s.reason));
  throw new LaunchRefusal(409, {
    code: overCap ? 'packet_over_cap' : 'source_gone',
    error: lost.map((s) => `${s.token} cannot be used (${s.reason})`).join('; '),
  });
}

function retryDraftScope(proposal: ArtifactProposal): string {
  return JSON.stringify([
    proposal.filedIn?.projectId ?? null,
    [...(proposal.repoRefs ?? [])].sort(),
    proposal.sources.filter((s) => s.status === 'ok').map((s) => s.token).sort(),
  ]);
}

export class CreateLauncher implements ProposalDispatcher {
  constructor(private readonly deps: CreateLauncherDeps) {}

  /** Proposal authorization uses these same readers, including a runtime's custom attachment store. */
  documentPacketDeps(): PacketDeps {
    return this.deps.packetDeps;
  }

  async find(identity: ProposalIdentity): Promise<boolean> {
    return this.deps.runExists(identity.runId);
  }

  /** Busy until the attempt's outcome is recorded (§6.2), once its run exists. A launch that never produced a run is
   *  not busy: Go again resumes it. */
  async live(runId: string): Promise<boolean> {
    const hit = this.deps.bindings.attemptOf(runId);
    if (hit === null || hit.attempt.outcome !== undefined) return false;
    return hit.attempt.launchedAt !== undefined || (await this.deps.runExists(runId));
  }

  /** A document with an attempt still without an outcome, whose run exists. */
  async docBusy(artifactRef: string): Promise<boolean> {
    const a = this.deps.bindings.busy(artifactRef);
    return a !== null && (a.launchedAt !== undefined || (await this.deps.runExists(a.runId)));
  }

  async launch(d: ProposalDispatch): Promise<void> {
    const launchBound = this.deps.launchBound;
    if (launchBound === null) throw new Error('documents cannot be drafted on this daemon (its draft seam is not armed)');
    const ref = d.identity.artifactRef === null ? null : parseArtifactRef(d.identity.artifactRef);
    if (ref === null) throw new Error('the proposal names no document');
    const res = d.resolution;
    const projectId = ref.mount === UNFILED_MOUNT ? null : ref.mount;
    const root = await this.deps.docsRoot(ref.projectId);
    if (root === null) throw new Error(`${projectId === null ? 'Unfiled' : `project ${projectId}`} is no longer on this daemon`);
    const held = this.deps.bindings.get(ref.ref);
    const beforeFence = res.sourceRunId === undefined ? undefined : readDocHead(root, ref.doc)?.head ?? 0;
    const priorDraftToken = held === null || beforeFence === undefined ? undefined : this.keepRetryDraft(d, held, beforeFence);
    // Fence the prior output before reading the launch base. Only its read-only source copy survives.
    this.deps.fence?.(ref.doc, (held?.attempts ?? []).map((a) => a.runId).filter((id) => id !== d.identity.runId), ref.mount);
    const head = readDocHead(root, ref.doc);

    // 1. Recorded before anything is created or launched. A retry keeps the binding's repositories, graph, cutoff, chat
    //    instance and the project the chat itself was in (which says whether the packet is re-checked).
    const repos = held?.repos ?? (await this.boundRepos(res));
    // The stored graph binding. A document moved out of the chat's own scope gets none: a project graph would reach
    // repositories the move cut (§4.2), and only the accepted ones are snapshotted.
    const scopeProject = scopeProjectOf(this.deps.records(d.chatId), res);
    // ...and none when the person changed the repositories either (cleared or narrowed): the graph would reach past them.
    const accepted = foldProposals(this.deps.records(d.chatId)).get(d.pid)?.accepting?.edits ?? null;
    const reposEdited = accepted !== null && (accepted.repos !== undefined || accepted.project !== undefined);
    const graphDb = held !== null ? held.graphDb : scopeProject !== projectId || reposEdited || (res.repoRefs ?? []).length === 0 ? null : await this.deps.graphFor(projectId, d.chatId);
    const base = head?.head ?? 0;
    const binding = this.deps.bindings.begin(
      {
        ref: ref.ref,
        mount: ref.mount,
        doc: ref.doc,
        projectId,
        owner: d.actor.id,
        chatId: d.chatId,
        chatInstance: this.deps.instanceOf(d.chatId),
        scopeProject,
        proposalId: d.pid,
        cutoffTurnId: packetCutoff(this.deps.records(d.chatId), d.pid, res.turnId),
        repos,
        graphDb,
      },
      { pid: d.pid, runId: d.identity.runId, base },
    );
    const attempt = binding.attempts.find((a) => a.runId === d.identity.runId)!;
    const clisJson = res.helpers !== null ? this.deps.clisJsonFor(res.helpers.seats, res.helpers.check) : null;
    if (clisJson === null) throw new Error('a helper on the card can no longer work; choose two helpers and Go again');
    if (res.helpers?.check !== undefined && res.helpers.seats[0] !== undefined) this.deps.recordAuthorModel?.(d.identity.runId, res.helpers.seats[0], res.helpers.check.writerModel);

    // 2. The document, created only if it is missing.
    if (head === null) {
      const r = await this.deps.createDoc(
        ref.projectId,
        {
          name: ref.doc,
          kind: 'source',
          brief: res.brief ?? res.what.title,
          style: this.deps.styleOf(res.what.entry),
          chat_id: d.chatId,
          proposal_id: d.pid,
          ...(binding.repos.length > 0 ? { repo_refs: binding.repos.map((r) => r.id) } : {}),
          clisJson,
          channel: 'studio',
          actor: d.actor.id,
        },
        d.actor.id,
      );
      const answered = readDocHead(root, ref.doc);
      if ((r.status < 200 || r.status >= 300) && !(r.status === 409 && answered !== null)) {
        const why = (r.body as { error?: unknown } | null)?.error;
        throw new Error(`the document could not be created (${r.status}${typeof why === 'string' ? `: ${why}` : ''})`);
      }
    }
    // The document as it is now, the one just created or adopted (a 409 is someone else's create) alike: a demo or a
    // retired document answers nothing, so a draft for it would never land and its chat would stay busy.
    const refuseUnanswerable = (): void => {
      if (readDocHead(root, ref.doc)?.kind === 'demo') throw new Error(`${ref.ref} is a demo, not a document`);
      if (docRetired(root, ref.doc)) throw new Error(`${ref.ref} was deleted; ask again in the chat to make a new document`);
    };
    refuseUnanswerable();

    // 3. The packet, then the draft with the derived run id. The chat is read through its own instance: after a reuse of
    //    its id it is the archived chat, and when it is gone only what the canonical packet already holds is used.
    const chatNow = this.deps.chatIdOf(binding.chatId, binding.chatInstance);
    const packet = await buildSourcePacket(
      {
        runId: d.identity.runId,
        chatId: binding.chatId,
        pid: d.pid,
        cutoffTurnId: binding.cutoffTurnId,
        resolution: res,
        records: chatNow === null ? [] : this.deps.records(chatNow),
        ...(chatNow !== null ? { storageChatId: chatNow } : {}),
        held: { tokens: binding.tokens, bytes: (name) => this.deps.bindings.packetBytes(ref.ref, name) },
        ...(priorDraftToken !== undefined && base === beforeFence ? { priorDraftToken } : {}),
        ...(binding.scopeProject !== binding.projectId ? { recheckProject: binding.projectId } : {}),
      },
      this.deps.packetDeps,
    );
    refuseLostSources(res, packet);
    if (priorDraftToken !== undefined && base === beforeFence && packet.tokens[priorDraftToken] === undefined) {
      this.deps.log?.(`[proposals] ${d.pid}: omitted the earlier draft to keep the requested sources within the packet limit`);
    }
    // Read again after the packet's awaits: a document retired meanwhile is refused here, not drafted (xreview r5).
    refuseUnanswerable();
    this.deps.bindings.addPacket(ref.ref, packet.canonical, packet.tokens);
    this.deps.log?.(
      `[proposals] ${d.pid}: ${ref.ref} run ${d.identity.runId} — packet ${packet.files.length} file(s)` +
        `${packet.struck.length > 0 ? `, ${packet.struck.length} left out` : ''}`,
    );
    await launchBound({
      documentId: ref.doc,
      ...(projectId !== null ? { projectId } : {}),
      brief: res.brief ?? res.what.title,
      style: this.deps.styleOf(res.what.entry),
      runId: d.identity.runId,
      ...(res.shape !== undefined ? { shape: res.shape } : {}),
      // Resolve this instance when the draft seam records the launch, after its awaits.
      chatId: binding.chatId,
      chatInstance: binding.chatInstance,
      proposalId: d.pid,
      artifactRef: ref.ref,
      repos: binding.repos.map((r) => ({ repoRef: r.id, name: r.name, rootPath: r.rootPath })),
      graphDb: binding.graphDb,
      clisJson,
      ...(res.helpers !== null && res.helpers.seats[0] !== undefined ? { primary: res.helpers.seats[0] } : {}),
      packet,
      base: attempt.base,
      actor: d.actor.id,
    });
  }

  private keepRetryDraft(d: ProposalDispatch, binding: DocBinding, base: number): string | undefined {
    const prior = binding.attempts.find((a) => a.runId === d.resolution.sourceRunId);
    if (prior?.outcome?.kind !== 'failed' || prior.base !== base) return undefined;
    if (this.deps.chatIdOf(binding.chatId, binding.chatInstance) !== d.chatId) return undefined;
    const original = foldProposals(this.deps.records(d.chatId)).get(prior.pid)?.accepting?.resolution;
    if (original === undefined || retryDraftScope(original) !== retryDraftScope(d.resolution)) return undefined;
    const token = `retry-draft:${prior.runId}`;
    if (binding.tokens[token]?.length === 1) return token;
    let bytes: Buffer | null | undefined;
    try {
      bytes = this.deps.readPriorDraft?.(binding.doc, prior.runId, binding.mount);
    } catch (err) {
      // Only the optional output may exceed this limit. Keep identity, containment and other read errors visible.
      if ((err as NodeJS.ErrnoException).code !== 'EFBIG') throw err;
      this.deps.log?.(`[proposals] ${d.pid}: omitted the earlier draft because it exceeds ${PACKET_FILE_MAX_BYTES / 1024} KB`);
      return undefined;
    }
    if (bytes === undefined || bytes === null || bytes.length === 0) return undefined;
    const name = `prior-draft-${prior.runId}.html`;
    this.deps.bindings.addPacket(binding.ref, [{ name, bytes }], { [token]: [name] });
    return token;
  }

  /** The resolution's repositories with their registered roots (a repository unregistered since is left out, said). */
  private async boundRepos(res: ArtifactProposal): Promise<BoundRepo[]> {
    const want = res.repoRefs ?? [];
    if (want.length === 0) return [];
    const all = await this.deps.repos();
    const out: BoundRepo[] = [];
    for (const id of want) {
      const hit = all.find((r) => r.id === id);
      if (hit === undefined) this.deps.log?.(`[proposals] ${res.pid}: repository ${id} is no longer registered — not grounded on it`);
      else out.push({ id: hit.id, name: hit.name, rootPath: hit.rootPath });
    }
    return out;
  }
}

/** The project the chat itself was in when the proposal was made (its first record, before any edit): a resolution
 *  re-filed by an edit differs from it, and then the packet is re-checked against the document's project (§4.2). A
 *  `null` there is a real answer (a chat in no project), never "unknown". */
function scopeProjectOf(records: readonly ChatTranscriptRecord[], res: ArtifactProposal): string | null {
  const first = records.find((r): r is Extract<ChatTranscriptRecord, { kind: 'proposal' }> => r.kind === 'proposal' && r.proposal.pid === res.pid);
  return first !== undefined ? first.proposal.filedIn.projectId : res.filedIn.projectId;
}

/** The route project of a mount (`default` for Unfiled). */
export function routeProjectOf(mount: string): string {
  return mount === UNFILED_MOUNT ? DEFAULT_PROJECT_ID : mount;
}

export interface ReconcileDeps {
  bindings: DocBindingStore;
  sessions(): Promise<SessionView[]>;
  /** Recheck a previously running job before cancellation, since another job can take 30 s to drain. */
  current?(runId: string): Promise<SessionView | undefined>;
  /** At a human hold, recover only the original create's completion observer. Never launch or decide. */
  watchHeld?: InteractiveDraftSubscription['watchHeld'];
  /** Positive launch provenance. A binding or display actor alone never authorizes an adoption. */
  canRecordHeld?(binding: DocBinding, attempt: DocBindingAttempt, actor: string): boolean;
  records?(chatId: string): readonly ChatTranscriptRecord[];
  /** Raw engine views do not include Crew's membership join. */
  projectOf?(runId: string): string | undefined;
  cancelRun(runId: string): Promise<unknown>;
  /** The document's versions now: its head and, per version, the run that made it (the
   *  I1 contract: `run_id` on each new entry). `null` = not readable. */
  docVersions(projectId: string | null, doc: string): { head: number; byRun: Map<string, number> } | null;
  /** The id the binding's chat is kept under now (its own, or an archive id after a reuse), or `null`. */
  chatIdOf(chatId: string, instance: string | null): string | null;
  /** Decide an `accepting` proposal whose run exists (A2's adopt). */
  settleAccepting(chatId: string, pid: string): Promise<boolean>;
  /** The run's `run.launched` facts (chat, proposal, artifact, document), recorded again when a crash lost them. */
  ensureLaunchRecord(binding: DocBinding, attempt: DocBindingAttempt): void;
  /** An outcome this reconcile recorded, or a failure whose publication a crash cut short (release, `landing_failed`,
   *  retry card: each idempotent). */
  onOutcome(ref: string, runId: string, outcome: BoundOutcome): void;
  /** Whether the run's `run.landing_failed` is on record (the audit append is asynchronous: a crash can lose it after
   *  the binding said "published"). */
  hasLandingFailed(runId: string): boolean;
  /** Every attempt's document, every boot (a recovered run keeps its document link across restarts). */
  linkDocument(runId: string, doc: string): void;
  /** (crew#2366, #2367) This waiting run's document can no longer be saved, so continuing it would lose the work. */
  onUnsaved?(runId: string): void;
  /** Every run that waited at the start has been checked (also when the check failed). */
  onHeldChecked?(): void;
  log(msg: string): void;
  /** How long a cancelled run is waited for, ms (default 30 s). */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);

/**
 * DES-CHAT-ARTIFACTS-001 §6.2 (A3): at daemon start, BEFORE the generic boot resume (which skips bound runs),
 * a human hold remains the person's to decide. For other attempts an `accepting` proposal whose run exists is decided, and
 * the run's launch facts are recorded again if a crash lost them. An attempt crew had announced landed when the
 * document's manifest names its run (the I1 contract). Every other attempt with a run lost its seam flight in the restart: its
 * engine run is cancelled to a CONFIRMED terminal state, then "interrupted by a restart" is recorded, and only then are
 * the chat and the document released and Try again offered, so an old attempt never runs beside a new one (a retry
 * also removes the old attempt's folder, so an announce of it still on the bus cannot land). Never a redispatch. An
 * attempt with no run is left alone: its card's "Go again" resumes the same identity. A failure whose publication a
 * crash cut short is published again.
 */
export async function reconcileBoundAttempts(deps: ReconcileDeps): Promise<void> {
  const all = deps.bindings.all();
  for (const b of all) {
    for (const a of b.attempts) {
      deps.linkDocument(a.runId, b.doc);
      if (a.outcome?.kind === 'failed' && (a.published !== true || !deps.hasLandingFailed(a.runId))) deps.onOutcome(b.ref, a.runId, a.outcome);
    }
  }
  const pending = all.flatMap((b) => b.attempts.filter((a) => a.outcome === undefined).map((a) => ({ b, a })));
  if (pending.length === 0) {
    deps.onHeldChecked?.();
    return;
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const views = new Map((await deps.sessions().catch((err: unknown) => {
    // Nothing follows any of them now.
    for (const { a } of pending) if (a.emittedAt === undefined) deps.onUnsaved?.(a.runId);
    deps.onHeldChecked?.();
    throw err;
  })).map((v) => [v.session.id, v] as const));
  // Arm held creates before waiting for ANY other run to stop. The engine persists the decision, not our
  // completion observer. Recover only a person's existing Go receipt, never decide the job's open gate.
  async function preserve(b: DocBinding, a: DocBindingAttempt, view: SessionView): Promise<void> {
    try {
      if (a.emittedAt === undefined && deps.watchHeld !== undefined) {
        const project = deps.projectOf === undefined ? view.session.project_id ?? null : deps.projectOf(a.runId) ?? null;
        const refine = a.op === 'refine';
        const id = refine ? a.chatId : b.chatId;
        const instance = refine ? a.chatInstance : b.chatInstance;
        const chat = id && instance ? deps.chatIdOf(id, instance) : null;
        const read = () => chat === null ? undefined : foldProposals(deps.records?.(chat) ?? []).get(a.pid);
        const card = read();
        const go = card?.accepting;
        const matched = project === b.projectId && go?.identity.runId === a.runId && go.identity.artifactRef === b.ref
          && (refine || go.actor === b.owner) && go.resolution.pid === a.pid && go.resolution.chatId === id
          && go.resolution.kind === (refine ? 'refine' : 'create');
        const decided = (c: typeof card) => c?.state === 'decided' && c.decision === 'go'
          && c.result?.stub === false && c.result.runId === a.runId && c.result.artifactRef === b.ref;
        let adopt: (() => Promise<boolean>) | undefined;
        // A Go records intent, not ownership. Conflicting or unavailable owner evidence must prevent
        // observing the draft as well as adopting a launch, even when a decided receipt survived.
        const eligible = matched && chat !== null && (card?.state === 'accepting' || decided(card))
          && view.session.workflow_id === (refine ? INTERACTIVE_CHAT_WORKFLOW : draftPresetFor(go.resolution.shape?.card, go.resolution.shape?.option))
          && deps.canRecordHeld?.(b, a, go.actor) === true;
        if (eligible) {
          // A refine's accepting actor may differ from the document's first author.
          deps.ensureLaunchRecord({ ...b, owner: go.actor }, a);
          if (card?.state === 'accepting') adopt = async () => {
            await deps.settleAccepting(chat, a.pid);
            return decided(read());
          };
        }
        if (refine) await adopt?.();
        else if (await deps.watchHeld(view, eligible && (decided(card) || adopt) ? go.resolution : null, adopt)) return;
      }
    } catch {
      // A missing transcript, unreadable source or disabled seam must never turn into a cancellation.
    }
    // An announced draft is already on its way to the document; nothing is lost by continuing.
    if (a.emittedAt === undefined) deps.onUnsaved?.(a.runId);
    deps.log(`[proposals] boot: run ${a.runId} is waiting for a human decision. Its draft could not be verified after restart. Review the job before deciding. If no draft lands, use Try again after the run ends. If the draft service is offline, restart with it enabled first.`);
  }
  await Promise.all(pending.map(({ b, a }) => {
    const view = views.get(a.runId);
    return view?.session.status === 'awaiting_human' ? preserve(b, a, view) : undefined;
  }));
  deps.onHeldChecked?.();
  for (const { b, a } of pending) {
    const view = views.get(a.runId);
    if (view === undefined) {
      // Never handed to the engine (a crash before the launch call, or a launch that failed): not busy. Go again
      // resumes the same identity.
      if (a.launchingAt !== undefined) deps.bindings.clearLaunching(b.ref, a.runId);
      continue;
    }
    if (view.session.status === 'awaiting_human') continue;
    deps.ensureLaunchRecord(b, a);
    // A5: a refine accepted in another chat is settled in that chat.
    const chatNow = a.chatId !== undefined ? deps.chatIdOf(a.chatId, a.chatInstance ?? null) : deps.chatIdOf(b.chatId, b.chatInstance);
    if (chatNow !== null) await deps.settleAccepting(chatNow, a.pid).catch(() => false);
    if (a.emittedAt !== undefined) {
      const v = deps.docVersions(b.projectId, b.doc);
      const landedAt = v?.byRun.get(a.runId);
      if (landedAt !== undefined) {
        const landed: BoundOutcome = { kind: 'landed', version: landedAt };
        if (deps.bindings.setOutcome(b.ref, a.runId, landed)) deps.onOutcome(b.ref, a.runId, landed);
        continue;
      }
    }
    let status = String(view.session.status);
    if (!TERMINAL_STATUSES.has(status) && deps.current !== undefined) {
      const now = await deps.current(a.runId).catch(() => undefined);
      if (now?.session.id !== a.runId) {
        deps.log(`[proposals] boot: could not confirm the current state of ${a.runId}. Review the job before stopping it.`);
        continue;
      }
      if (now.session.status === 'awaiting_human') {
        await preserve(b, a, now);
        continue;
      }
      status = String(now.session.status);
    }
    if (!TERMINAL_STATUSES.has(status)) {
      try {
        await deps.cancelRun(a.runId);
      } catch (err) {
        deps.log(`[proposals] boot: could not stop run ${a.runId} of ${b.ref}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const deadline = Date.now() + (deps.waitMs ?? 30_000);
      for (;;) {
        status = String((await deps.sessions()).find((v) => v.session.id === a.runId)?.session.status ?? status);
        if (TERMINAL_STATUSES.has(status) || Date.now() >= deadline) break;
        await sleep(500);
      }
      if (!TERMINAL_STATUSES.has(status)) {
        // Its terminal frame settles it later (the draft seam records the interruption for a run it holds no flight for).
        deps.log(`[proposals] boot: run ${a.runId} of ${b.ref} is still ${status}; the document stays busy until it ends`);
        continue;
      }
    }
    const outcome: BoundOutcome = { kind: 'failed', reason: 'interrupted by a restart' };
    if (deps.bindings.setOutcome(b.ref, a.runId, outcome)) deps.onOutcome(b.ref, a.runId, outcome);
    deps.log(`[proposals] boot: ${b.ref} run ${a.runId} was interrupted by the restart (engine ${status}); released, Try again offered`);
  }
}

/**
 * A document's head and which run made each version, read from its `versions.json` beneath the docs root (no link
 * followed). `null` when the manifest cannot be read.
 */
/**
 * The chat a recovered attempt is filed under: the binding's own chat instance where it is kept now (its archive id after
 * a reuse); none when that instance is gone, never the bare id a later chat may have taken since (xreview r5). A chat
 * that had no instance when Go was pressed can only be named by its id.
 */
export function recoveredChatId(
  history: { idOfInstance(id: string, instance: string | null): string | null },
  b: Pick<DocBinding, 'chatId' | 'chatInstance'>,
): string | null {
  return b.chatInstance === null ? b.chatId : history.idOfInstance(b.chatId, b.chatInstance);
}

/** The `run.launched` detail boot writes for a recovered attempt whose launch record is missing: the chat, proposal,
 *  artifact and document from the binding, as the draft seam would have, under the chat as it is kept now. */
export function recoveredLaunchDetail(
  history: { idOfInstance(id: string, instance: string | null): string | null },
  b: Pick<DocBinding, 'chatId' | 'chatInstance' | 'owner' | 'ref'>,
  a: Pick<DocBindingAttempt, 'pid' | 'chatId' | 'chatInstance'>,
): Record<string, unknown> {
  // A5: a refine accepted in another chat is filed under that chat (codex A5 r1).
  const chatNow = recoveredChatId(history, a.chatId !== undefined ? { chatId: a.chatId, chatInstance: a.chatInstance ?? null } : b);
  return { deliver: 'none', channel: 'studio', actor: b.owner, ...(chatNow !== null ? { chatId: chatNow } : {}), proposalId: a.pid, artifactRef: b.ref, recoveredAtBoot: true };
}

export function docVersionsOf(docsRoot: string, doc: string): { head: number; byRun: Map<string, number> } | null {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(doc)) return null;
  try {
    const root = realpathSync(docsRoot);
    const m = JSON.parse(readBeneath(root, `${doc}/versions.json`, 2 * 1024 * 1024).data.toString('utf8')) as { head?: unknown; versions?: unknown };
    if (typeof m.head !== 'number' || !Number.isInteger(m.head) || m.head < 0) return null;
    const byRun = new Map<string, number>();
    for (const e of Array.isArray(m.versions) ? (m.versions as Array<Record<string, unknown>>) : []) {
      if (e === null || typeof e !== 'object' || !('run_id' in e)) continue;
      if (typeof e['run_id'] === 'string' && typeof e['version'] === 'number') byRun.set(e['run_id'], e['version']);
    }
    return { head: m.head, byRun };
  } catch {
    return null;
  }
}

/** Whether interactive retired (tombstoned) the document: its manifest carries `retired_at`. */
function docRetired(docsRoot: string, doc: string): boolean {
  try {
    const m = JSON.parse(readBeneath(realpathSync(docsRoot), `${doc}/versions.json`, 2 * 1024 * 1024).data.toString('utf8')) as { retired_at?: unknown };
    return typeof m.retired_at === 'string' && m.retired_at !== '';
  } catch {
    return false;
  }
}
