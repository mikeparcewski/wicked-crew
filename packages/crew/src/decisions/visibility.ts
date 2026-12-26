/**
 * Who may see one captured decision. THE rule for the decision routes and for the `/ws` frames that name a decision,
 * so a live notice never reaches a person whose read of the same decision would be refused.
 *
 * Under `auth: required` a decision taken in a chat (or in a chat's own run) belongs to the person who opened that chat;
 * every other decision is the team's. `auth: off` (local single-user mode) hides nothing.
 */
import type { DecisionRecord } from './types.js';

export interface DecisionVisibilityDeps {
  authMode: () => string;
  /** True when the run is a private chat's run this actor may not see. */
  runHidden: (runId: string, actorId: string | null) => boolean;
  chatHistory: () => {
    ownedBy(id: string, actorId: string | null): boolean;
    ownedAt(id: string, actorId: string, at: number): boolean;
    idOfInstance(id: string, instance: string | null): string | null;
  } | null;
}

export function decisionVisibleTo(deps: DecisionVisibilityDeps, { origin, at }: DecisionRecord, actorId: string | null): boolean {
  if (origin.run_id !== undefined && deps.runHidden(origin.run_id, actorId)) return false;
  if (origin.chat_id === undefined || deps.authMode() !== 'required') return true;
  const history = deps.chatHistory();
  if (history === null || actorId === null || origin.auth_mode !== 'required' || origin.actor?.id !== actorId) return false;
  if (origin.chat_instance === undefined) return history.ownedAt(origin.chat_id, actorId, at);
  const id = history.idOfInstance(origin.chat_id, origin.chat_instance);
  return id !== null && history.ownedBy(id, actorId);
}
