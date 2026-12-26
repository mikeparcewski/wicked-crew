/**
 * Owner-only visibility for the run a chat launches (the chat-path run) and for a live chat's frames and search hits.
 *
 * The first message of a chat is launched as the chat's own run (an ask-path run): its `problem` is the person's whole
 * question and its unit `instructions` can carry earlier messages of that chat. Chats are per opener under
 * `auth: required`, but a run is an ordinary project record and every `observer` read it unredacted.
 *
 * Contract (watcher decisions):
 *   - Every ask-path run (`isAskPath`: a chat's own run, with or without a read-only workflow) is private to the chat's
 *     opener. A job (a proposal's Go, a direct `POST /runs`, a schedule) is not ask-path and stays shared.
 *   - Private means: visible only to the actor recorded as the chat's opener (`ChatHistoryStore.ownedBy`). Role does not
 *     matter: an admin is not the opener either.
 *   - FAIL CLOSED under `auth: required`: a chat-path run whose chat is unknown, has no recorded opener, or whose chat
 *     store is absent is hidden from everyone. `auth: off` (local single-user mode) is unchanged.
 *   - A hidden run answers exactly like an unknown run (the caller sends the unknown-run 404).
 *   - R4: the private mark is DURABLE and independent of the audit trail (`ChatHistoryStore.markPrivateRun`, written and fsynced
 *     before the run launches). When the mark store or the launch history cannot be read, the predicate FAILS CLOSED: a run
 *     with a chat link, a chat-derived shape or no launch record is private; only positive evidence of an explicit shared job
 *     (a chat proposal's Go, `fromProposal`) makes such a run shared. A run with a launch record and no chat link (a campaign
 *     node, an engine-origin run, a schedule) is never hidden.
 */
import type { RunTimingIndex } from './run-timing-index.js';

const ENGINE_NODE_RUN = /^[^\s:]+:[^\s:]+:a\d+$/u;

export interface ChatRunPrivacyDeps {
  /** `'required'` only: local mode keeps every run visible. */
  authMode: () => string;
  runTimingIndex: Pick<RunTimingIndex, 'isAskPath' | 'chatIdFor'> & Partial<Pick<RunTimingIndex, 'hasLaunchRecord' | 'launchHistoryIsUnreadable' | 'isSharedJobLaunch' | 'isDirectJobLaunch' | 'chatWorkflowOf'>>;
  /** `null` when there is no chat store. A getter, so it may be bound after the deps are built. */
  chatHistory: () => {
    ownedBy(id: string, actorId: string | null): boolean;
    /** Whether a chat entry exists under this id (used to tell a chat id from a run id inside free text). */
    has?(id: string): boolean;
    idOfInstance?(id: string, instance: string | null): string | null;
    privateRunMark?(sessionId: string): { chatId: string; instance?: string } | 'none' | 'unreadable';
  } | null;
}

/** True when `chatId` is a chat `actorId` may not see (live frames, search hits). `actorId` undefined = no person (a schedule). */
export function chatHiddenFrom(deps: ChatRunPrivacyDeps, chatId: string | undefined, actorId: string | null | undefined): boolean {
  if (deps.authMode() !== 'required') return false;
  const store = deps.chatHistory();
  if (store === null || chatId === undefined || chatId === '' || actorId === undefined) return true;
  return !store.ownedBy(chatId, actorId);
}

/** The ONE predicate: is `runId` a chat's own (private) run, in team mode? */
export function isPrivateChatRun(deps: ChatRunPrivacyDeps, runId: string): boolean {
  if (deps.authMode() !== 'required') return false;
  const idx = deps.runTimingIndex;
  const store = deps.chatHistory();
  // No chat store at all: no mark can exist (nothing to read), and every chat-path run is hidden by `chatHiddenFrom`.
  const mark = store?.privateRunMark?.(runId) ?? 'none';
  if (typeof mark === 'object') return true; // the durable mark, written before the launch
  if (idx.isAskPath(runId)) return true; // the launch record's flag
  if (idx.isSharedJobLaunch?.(runId) === true) return false; // positive evidence: an explicit shared job (a proposal's Go)
  // A surviving chat link without evidence of an explicit job is private even on a readable store.
  // A campaign node's run id (`<campaign>:<node>:a<attempt>`) is engine-origin: never read as a chat's.
  if (ENGINE_NODE_RUN.test(runId)) return false;
  const failClosed = mark === 'unreadable' || idx.launchHistoryIsUnreadable?.() === true;
  if (idx.chatWorkflowOf?.(runId) !== undefined) return true;
  if (idx.chatIdFor(runId) !== undefined) return failClosed || idx.isDirectJobLaunch?.(runId) !== true;
  return failClosed && idx.hasLaunchRecord?.(runId) !== true;
}

/** A run belongs to the chat instance that launched it, even after deletion or reuse of the route id. */
function chatOfRun(deps: ChatRunPrivacyDeps, runId: string): string | undefined {
  const store = deps.chatHistory();
  const mark = store?.privateRunMark?.(runId);
  if (mark === 'unreadable') return undefined;
  if (typeof mark !== 'object') return deps.runTimingIndex.chatIdFor(runId);
  if (mark.chatId === '') return undefined;
  if (store?.idOfInstance === undefined) return mark.chatId;
  return mark.instance === undefined ? undefined : store.idOfInstance(mark.chatId, mark.instance) ?? undefined;
}

/** True when `runId` is a chat-path run `actorId` may not see. */
export function plainChatRunHidden(deps: ChatRunPrivacyDeps, runId: string, actorId: string | null | undefined): boolean {
  if (!isPrivateChatRun(deps, runId)) return false;
  return chatHiddenFrom(deps, chatOfRun(deps, runId), actorId);
}

// ── The OUTPUT-BOUNDARY filter (G17 ws fix) ────────────────────────────────────────────────────────────────────────────────
//
// Frames reach a socket through ONE write point (`events/bus.ts` `broadcast`, per-socket `allow`). The earlier filter looked only
// at the TOP-LEVEL `session`, `chat`, `chatId` and `chat_id`. Frames that carry the same ids and the person's text NESTED
// (`teamEvent.event.payload.run_id`, `interactiveEvent.event.payload`, `projectActivity.payload`, `mcpCallCompleted.record`,
// `runChained.from`) crossed unfiltered. The audience of a frame is therefore derived HERE, at the write, from every run or chat
// id the frame names anywhere, by the same central predicates the reads use:
//   - run-readers: a frame naming a private chat run reaches only that chat's opener (admin included);
//   - a frame naming a shared job, an engine or campaign run, or no run or chat at all (project and org level: members,
//     presence, activity) is unchanged;
//   - FAIL CLOSED: an unknown actor, an unreadable mark store or launch history, or a frame too large to scan is dropped for
//     everyone who is not provably the owner. `auth: off` (local mode) is never filtered.
// No field is added to any frame: nothing on the wire changes for a consumer.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const RUN_KEYS = new Set(['session', 'sessionid', 'run', 'runid', 'from', 'parent', 'parentrun', 'parentsession', 'sourcerun', 'sourcesession', 'rootrun', 'originrun', 'distillrunid', 'sourcerunid']);
const CHAT_KEYS = new Set(['chat', 'chatid', 'conversation', 'conversationid', 'chatref', 'sourcechat', 'parentchat', 'chatinstance']);
const MAX_NODES = 5000;
const MAX_DEPTH = 10;

export interface FrameRefs { runs: Set<string>; chats: Set<string>; tokens: Set<string>; truncated: boolean }
const refsMemo = new WeakMap<object, FrameRefs>();

/** Every run id, chat id and UUID-shaped token a frame names, at any depth (memoised per frame object). */
export function frameRefs(frame: unknown): FrameRefs {
  if (typeof frame === 'object' && frame !== null) {
    const hit = refsMemo.get(frame);
    if (hit !== undefined) return hit;
  }
  const refs: FrameRefs = { runs: new Set(), chats: new Set(), tokens: new Set(), truncated: false };
  let nodes = 0;
  const tokens = (text: string): void => {
    if (text.length < 36) return;
    for (const m of text.matchAll(UUID)) refs.tokens.add(m[0].toLowerCase());
  };
  const walk = (value: unknown, depth: number, key: string | null, parent: Record<string, unknown> | null): void => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) { refs.truncated = true; return; }
    if (typeof value === 'string') {
      const nk = key === null ? '' : key.replace(/[-_]/gu, '').toLowerCase();
      if (value !== '' && value.length <= 200) {
        if (RUN_KEYS.has(nk)) refs.runs.add(value);
        else if (CHAT_KEYS.has(nk)) refs.chats.add(value);
        else if (nk === 'ref' && parent !== null && typeof parent['kind'] === 'string') {
          if (/run/iu.test(parent['kind'])) refs.runs.add(value);
          else if (/chat/iu.test(parent['kind'])) refs.chats.add(value);
        }
      }
      tokens(value);
      return;
    }
    if (Array.isArray(value)) { for (const v of value) walk(v, depth + 1, key, parent); return; }
    if (typeof value === 'object' && value !== null) {
      const rec = value as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) { tokens(k); walk(v, depth + 1, k, rec); }
    }
  };
  walk(frame, 0, null, null);
  if (typeof frame === 'object' && frame !== null) refsMemo.set(frame, refs);
  return refs;
}

/** True when a frame (or record) names a run or chat `actorId` may not read. `actorId` undefined or null = no provable person. */
export function frameHiddenFrom(deps: ChatRunPrivacyDeps, frame: unknown, actorId: string | null | undefined): boolean {
  if (deps.authMode() !== 'required') return false;
  const refs = frameRefs(frame);
  // Too large or too deep to scan: unprovable, so only a frame that names nothing private-checkable could pass; drop it.
  if (refs.truncated) return true;
  for (const run of refs.runs) if (plainChatRunHidden(deps, run, actorId)) return true;
  for (const chat of refs.chats) if (chatHiddenFrom(deps, chat, actorId)) return true;
  const store = deps.chatHistory();
  for (const token of refs.tokens) {
    if (refs.runs.has(token) || refs.chats.has(token)) continue;
    if (plainChatRunHidden(deps, token, actorId)) return true;
    // A UUID in free text may be a chat id (the daemon mints chat ids as UUIDs): hidden unless it is the actor's own chat.
    if (store?.has?.(token) === true && chatHiddenFrom(deps, token, actorId)) return true;
  }
  return false;
}
