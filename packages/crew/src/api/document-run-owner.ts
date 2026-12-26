/**
 * Document attempts launch as the daemon. The accepting person's chat instance owns
 * the run. A display actor, a proposal id or a reusable chat route alone cannot grant access.
 */
import type { DocBinding, DocBindingAttempt, DocBindingStore } from '../interactive/doc-binding.js';
import type { ChatHistoryStore } from './chat-history.js';
import { proposalRunId } from './chat-proposals.js';
import type { RunTimingIndex } from './run-timing-index.js';

interface BoundRequest {
  runId: string;
  proposalId: string;
  artifactRef: string;
  chatId: string;
  actor?: string | undefined;
}

/** Resolve a create against the document's original chat, a refine against the
 *  accepting chat of that particular attempt. A later chat can reuse the route. */
function owner(history: ChatHistoryStore, b: DocBinding, a: DocBindingAttempt) {
  if (a.op !== undefined && a.op !== 'refine' && a.op !== 'create') return;
  const refine = a.op === 'refine';
  if (!refine && (a.chatId !== undefined || a.chatInstance !== undefined)) return;
  const id = refine ? a.chatId : b.chatId;
  const instance = refine ? a.chatInstance : b.chatInstance;
  if (!id || !instance || typeof id !== 'string' || typeof instance !== 'string' ||
      typeof a.pid !== 'string' || !a.pid || proposalRunId(a.pid) !== a.runId) return;
  const chat = history.idOfInstance(id, instance);
  if (chat === null) return;
  const entry = history.stateOf(chat);
  if (!entry?.actorId || entry.instance !== instance || (!refine && entry.actorId !== b.owner)) return;
  // proposal_accepting is persisted before dispatch. An interrupted launch can legitimately
  // have no proposal_decided yet. Do not adopt a quoted id or an inconsistent acceptance.
  let accepted = false;
  for (const r of history.messages(chat) ?? []) {
    if (r?.kind === 'proposal_decided' && r.pid === a.pid &&
        (r.actor !== entry.actorId || r.decision !== 'go' || r.result?.runId !== a.runId ||
         r.result.artifactRef !== b.ref || r.result.stub !== false)) return;
    if (r?.kind !== 'proposal_accepting' || r.pid !== a.pid) continue;
    if (r.actor !== entry.actorId || r.identity?.runId !== a.runId || r.identity.artifactRef !== b.ref ||
        r.resolution?.pid !== a.pid || r.resolution.kind !== (refine ? 'refine' : 'create') ||
        (r.resolution.chatId !== id && r.resolution.chatId !== chat)) return;
    accepted = true;
  }
  return accepted ? { chat, id, instance, actor: entry.actorId } : undefined;
}

/** A launch detail can contradict the owner proof, but can never establish it. */
function agrees(index: RunTimingIndex, run: string, found: NonNullable<ReturnType<typeof owner>>, b: DocBinding, a: DocBindingAttempt): boolean {
  const launch = index.proposalOf(run);
  const principal = index.principalFor(run);
  const display = index.launchActorFor(run);
  return !!a.launchedAt && launch?.proposalId === a.pid && launch.artifactRef === b.ref
    && (index.chatIdFor(run) === found.id || index.chatIdFor(run) === found.chat)
    && (principal === undefined || principal === found.actor) && (display === undefined || display === found.actor)
    && !index.isAskPath(run) && !index.isSharedJobLaunch(run) && !index.isDirectJobLaunch(run);
}

/**
 * May boot finish recording a Go the engine already accepted? Require the original durable
 * owner mark in team mode. A launch fact reconstructed from a binding cannot prove ownership.
 * An unfiled local operator has no team owner, and cannot adopt a private team's run.
 */
export function canRecordHeldLaunch(
  history: ChatHistoryStore, index: RunTimingIndex, bindings: DocBindingStore, team: boolean,
  b: DocBinding, a: DocBindingAttempt, actor: string,
): boolean {
  if (!a.launchedAt || proposalRunId(a.pid) !== a.runId || index.launchHistoryIsUnreadable()
    || index.isAskPath(a.runId) || index.isSharedJobLaunch(a.runId) || index.isDirectJobLaunch(a.runId)
    || bindings.all().flatMap(d => d.attempts.filter(t => t.runId === a.runId)).length !== 1) return false;
  const id = a.op === 'refine' ? a.chatId : b.chatId;
  const instance = a.op === 'refine' ? a.chatInstance : b.chatInstance;
  if (!id || !instance) return false;
  const chat = history.idOfInstance(id, instance);
  if (!chat) return false;
  const mark = history.privateRunMark(a.runId);
  if (team) {
    const found = owner(history, b, a);
    if (found?.actor !== actor || typeof mark !== 'object' || mark.instance !== instance
      || history.idOfInstance(mark.chatId, instance) !== chat) return false;
  } else if (history.stateOf(chat)?.actorId !== null || mark !== 'none') return false;
  return !index.hasLaunchRecord(a.runId) || agrees(index, a.runId, { chat, id, instance, actor }, b, a);
}

/** Called synchronously before handing a chat-bound draft to either subscriber. */
export function markDocumentRun(history: ChatHistoryStore, bindings: DocBindingStore, launch: BoundRequest, index: RunTimingIndex): void {
  const run = launch.runId;
  const b = bindings.get(launch.artifactRef);
  const hits = b?.attempts.filter(a => a.runId === run);
  const a = hits?.length === 1 ? hits[0] : undefined;
  const found = b && a && a.pid === launch.proposalId ? owner(history, b, a) : undefined;
  if (!found || !b || !a || found.actor !== launch.actor || (found.chat !== launch.chatId && found.id !== launch.chatId)) {
    throw new Error('Cannot establish who accepted this document request.');
  }
  const prior = history.privateRunMark(run);
  if (typeof prior === 'object' && prior.instance === found.instance &&
      history.idOfInstance(prior.chatId, prior.instance) === found.chat) return;
  // A retry card has its own fresh pid and run id. Re-Go for an existing attempt
  // must meet the same independent evidence requirements as startup recovery.
  // The engine reconciliation clears launchingAt only if a crash interrupted
  // the attempt before any session existed. Permit a fresh Go after that check.
  const fresh = prior === 'none' || (a.launchingAt === undefined && history.hasOnlyTemporaryHold(run));
  if (!fresh || index.hasLaunchRecord(run) || a.launchedAt !== undefined) {
    if ((prior !== 'none' && !(typeof prior === 'object' && prior.chatId === '' && history.hasEmptyRecoveryMark(run))) ||
        !agrees(index, run, found, b, a) || bindings.all().filter(d => d.attempts.some(t => t.runId === run)).length !== 1) {
      throw new Error('Cannot confirm this document run belongs to this conversation.');
    }
  }
  history.markPrivateRun(run, found.chat);
}

/** Before generic private-chat recovery, identify older draft launches from the
 *  independent binding, server transcript and durable launch record together. */
export function recoverDocumentRuns(history: ChatHistoryStore, index: RunTimingIndex, bindings: DocBindingStore) {
  const byRun = new Map<string, { b: DocBinding; a: DocBindingAttempt } | null>();
  for (const b of bindings.all()) {
    for (const a of b.attempts) {
      if (typeof a?.runId === 'string') byRun.set(a.runId, byRun.has(a.runId) ? null : { b, a });
    }
  }
  let repaired = 0;
  let unresolved = 0;
  for (const [run, hit] of byRun) {
    if (index.isAskPath(run) || index.isSharedJobLaunch(run) || index.isDirectJobLaunch(run)) continue;
    if (hit && !hit.a.launchedAt && !hit.a.launchingAt && !index.hasLaunchRecord(run)) continue;
    const mark = history.privateRunMark(run);
    if (typeof mark === 'object' && mark.chatId) continue; // never replace a positive mark
    try {
      if (hit && (mark === 'none' || (typeof mark === 'object' && history.hasEmptyRecoveryMark(run)))) {
        const found = owner(history, hit.b, hit.a);
        if (found && agrees(index, run, found, hit.b, hit.a)) {
          history.markPrivateRun(run, found.chat);
          repaired++;
          continue;
        }
      }
      // Even a rotated audit with no chat link must not make a bound draft public.
      if (mark === 'none' && hit?.a.launchedAt) history.markPrivateRun(run, '');
    } catch {
      index.markLaunchHistoryUnreadable();
    }
    history.withholdUnmarkedRun(run);
    unresolved++;
  }
  return { repaired, unresolved };
}
