/**
 * The assignments read model (weekly review, W-PR8; JOURNEY.md section 17; runtime contract S9): who ran which role on which
 * artifact, derived from rows that already exist (version receipts, stage records, stage reviews). No new store, nothing
 * written. What no row says is `null` / `unknown`, never a guess: the engine does not report the author's model yet.
 */

import type { Actor, AppAssignment, AppReceipt } from '../core/types.js';
import type { StageRecord } from './actions/stages.js';

export function assignmentsOf(input: { app: string; receipts: AppReceipt[]; stages: StageRecord[]; rootOf: (chat: string) => string; actor: Actor; /** The chat a turn was started from (the conversation-apps association), when one is on record. */ chatOfRun?: (runId: string) => string | null }): AppAssignment[] {
  const out: AppAssignment[] = [];
  const base = { model: null, modelSource: 'unknown' as const };
  // A version's rows belong to the conversation that started its turn, resolved through the association to the lineage root.
  const conversationOfRun = (runId: string): string | null => {
    const chat = input.chatOfRun?.(runId) ?? null;
    return chat === null ? null : input.rootOf(chat);
  };
  for (const r of [...input.receipts].sort((a, b) => a.version - b.version)) {
    const artifactRef = { app: input.app, version: r.version, tree: r.tree };
    if (r.kind === 'reviewed' && r.review !== undefined) {
      out.push({ role: 'builder', seat: r.review.builder, ...base, evidenceClass: 'E0', artifactRef, stage: null, conversationId: conversationOfRun(r.review.runId), runId: r.review.runId });
      out.push({ role: 'reviewer', seat: r.review.reviewer, ...base, evidenceClass: 'E3', artifactRef, stage: null, conversationId: conversationOfRun(r.review.runId), runId: r.review.runId });
    } else if (r.kind === 'accepted' && r.acceptance !== undefined) {
      out.push({ role: 'builder', seat: r.acceptance.builder, ...base, evidenceClass: 'E0', artifactRef, stage: null, conversationId: conversationOfRun(r.acceptance.runId), runId: r.acceptance.runId });
      out.push({ role: 'acceptor', seat: null, acceptedBy: r.acceptance.acceptedBy, ...base, evidenceClass: 'E4', artifactRef, stage: null, conversationId: conversationOfRun(r.acceptance.runId), runId: r.acceptance.runId });
    }
  }
  for (const s of [...input.stages].sort((a, b) => a.createdAt - b.createdAt)) {
    const conversationId = s.lineageRoot ?? s.conversation ?? null;
    const artifactRef = { app: input.app, version: s.version, tree: s.tree };
    const stage = { id: s.id, state: s.state, key: s.key, digest: s.digest };
    out.push({ role: 'writer', seat: null, acceptedBy: s.viewer, ...base, evidenceClass: 'E4', artifactRef, stage, conversationId, runId: s.record ?? null });
    if (s.review !== undefined) {
      out.push({ role: 'reviewer', seat: s.review.seat, model: s.review.model, modelSource: s.review.modelSource, evidenceClass: s.review.evidenceClass, artifactRef, stage, conversationId, runId: s.review.runId });
    }
  }
  return out;
}
