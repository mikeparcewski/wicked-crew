/**
 * Live notices for the team's shared results.
 *
 * A teammate with a page open learns that a shared record was added or changed from a `sharedChanged` frame, then reads
 * the list again over HTTP, where the ordinary access rules apply. The frame says WHAT KIND of record changed and which
 * one; it never carries a name, a text or a count (`SharedChangedFrame`, api-types).
 *
 * The audience is decided where every frame's is, at the socket (`server.ts`):
 *   - a frame about a job names it as `run_id` (never `session`: a page would take it for a frame OF the job; a member as `member: { kind, ref }`), so `frameHiddenFrom` keeps a
 *     private chat's run or chat from everyone but its opener;
 *   - a `decisionChanged` frame is checked against the decision itself ({@link decisionFrameHidden}).
 *
 * Personal work is never announced: a turn on an app nobody has accepted, a review-queue entry filed for a decision
 * (that decision's own frame reaches the people who may see it), chats, drafts and attachments have no row below.
 */
import type { Actor, AuditEntry, CoreEvent, SharedChangedFrame } from '../core/types.js';
import type { DecisionRecord } from '../decisions/types.js';
import type { ProjectBus } from '../projects/events.js';
import { MEMBERSHIP_ATTACHED, MEMBERSHIP_DETACHED, PROJECT_ARCHIVED, PROJECT_CREATED, PROJECT_UPDATED } from '../projects/events.js';
import { trustAtLeast } from './auth.js';

export type Announce = (frame: SharedChangedFrame) => void;
type Body = Omit<SharedChangedFrame, 'type'>;

const frameOf = (body: Body): SharedChangedFrame => ({ type: 'sharedChanged', ...body });
const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const named = (kind: SharedChangedFrame['kind'], id: unknown, projectId?: unknown): Body => ({
  kind,
  ...(text(id) !== undefined ? { id: text(id)! } : {}),
  ...(text(projectId) !== undefined ? { project_id: text(projectId)! } : {}),
});

/** The recorded actions that change a shared record. An action with no row here is not announced. */
const FROM_AUDIT: Readonly<Record<string, (detail: Record<string, unknown>, runId: string | undefined) => Body | null>> = {
  'schedule.saved': (d) => named('schedule', d['id']),
  'schedule.deleted': (d) => named('schedule', d['id']),
  'schedule.run_now': (d) => named('schedule', d['id']),
  'learn.schedule.saved': (d) => named('learn_schedule', d['id']),
  'learn.schedule.deleted': (d) => named('learn_schedule', d['id']),
  'learn.schedule.run_now': (d) => named('learn_schedule', d['id']),
  'governance.rule.upserted': (d) => named('rule', d['id']),
  'governance.rule.retired': (d) => named('rule', d['id']),
  'governance.policy.upserted': (d) => named('rule', d['id']),
  'governance.policy.retired': (d) => named('rule', d['id']),
  'governance.steering.imported': () => named('rule', undefined),
  'apps.app.created': (d) => named('app', d['app'], d['projectId']),
  'apps.app.archived': (d) => named('app', d['app']),
  'apps.app.unarchived': (d) => named('app', d['app']),
  'apps.version.landed': (d) => named('app', d['app']),
  'apps.turn.accepted': (d) => named('app', d['app']),
  'run.delivered': (_d, run) => aboutRun('run', run),
  'run.redelivered': (_d, run) => aboutRun('run', run),
  'run.resolved': (_d, run) => aboutRun('run', run),
  'run.codebase_archived': (_d, run) => aboutRun('run', run),
  // A seat's own proposal, through the estate relay: the run it worked for decides who hears of it.
  'estate.proposal.submitted': (_d, run) => aboutRun('proposal', run),
};

/** A record of a job. Without the job's id its audience cannot be decided, so nothing is said. */
function aboutRun(kind: SharedChangedFrame['kind'], runId: string | undefined): Body | null {
  return runId === undefined || runId === '' ? null : { kind, run_id: runId };
}

/** The notice for one audit entry, or `null` when it changes no shared record. */
export function sharedChangeOfAudit(entry: Pick<AuditEntry, 'action' | 'runId' | 'detail'>): SharedChangedFrame | null {
  const make = Object.hasOwn(FROM_AUDIT, entry.action) ? FROM_AUDIT[entry.action] : undefined;
  const body = make?.((entry.detail ?? {}) as Record<string, unknown>, entry.runId) ?? null;
  return body === null ? null : frameOf(body);
}

/** The notice for one post-commit project fact (`projects/events.ts`), or `null`. */
export function sharedChangeOfProjectFact(type: string, payload: Record<string, unknown>): SharedChangedFrame | null {
  const project = text(payload['project_id']);
  if (project === undefined) return null;
  if (type === PROJECT_CREATED || type === PROJECT_UPDATED || type === PROJECT_ARCHIVED) return frameOf(named('project', project, project));
  if (type !== MEMBERSHIP_ATTACHED && type !== MEMBERSHIP_DETACHED) return null;
  const member = (payload['member'] ?? {}) as Record<string, unknown>;
  const kind = text(member['kind']);
  const ref = text(member['ref']);
  // A member crew could not name may be someone's private chat: its audience cannot be decided, so nothing is said.
  if (kind === undefined || ref === undefined || kind === 'unknown') return null;
  return frameOf({ kind: 'member', project_id: project, member: { kind, ref } });
}

/** The same project bus, announcing each project and membership fact after it is emitted. */
export function announcingProjectBus(bus: ProjectBus, announce: Announce): ProjectBus {
  return {
    dbPath: bus.dbPath,
    stop: () => bus.stop(),
    emit: (type, payload, key) => {
      const frame = sharedChangeOfProjectFact(type, payload);
      if (frame !== null) announce(frame);
      return bus.emit(type, payload, key);
    },
  };
}

const ESTATE_WRITES: Readonly<Record<string, ReadonlyArray<SharedChangedFrame['kind']>>> = {
  'proposal.submit': ['proposal'],
  'proposal.approve': ['proposal', 'memory'],
  'proposal.reject': ['proposal'],
  'memory.capture': ['memory'],
  'memory.retire': ['memory'],
  'memory.unretire': ['memory'],
  'memory.erase': ['memory'],
  'knowledge.forget': ['knowledge'],
  'knowledge.replace_source': ['knowledge'],
};
/** An estate answer that says it changed nothing (`{ retired_count: 0 }`): there is nothing to announce. */
function changedNothing(answer: unknown): boolean {
  if (typeof answer !== 'object' || answer === null) return false;
  const counts = ['retired_count', 'restored_count', 'deleted_count', 'forgotten']
    .map((k) => (answer as Record<string, unknown>)[k]).filter((n) => typeof n === 'number');
  return counts.length > 0 && counts.every((n) => n === 0);
}

/** An estate client that announces each write it lands in the shared memory, knowledge or review queue. */
export function announcingEstate<A extends [string, Record<string, unknown>, ...unknown[]], R>(
  call: (...args: A) => Promise<R>,
  announce: Announce,
): (...args: A) => Promise<R> {
  return async (...args) => {
    const answer = await call(...args);
    const [tool, input] = args;
    const forDecision = tool === 'proposal.submit' && (input['payload'] as { decision?: unknown } | undefined)?.decision !== undefined;
    if (!forDecision && !changedNothing(answer)) {
      for (const kind of ESTATE_WRITES[tool] ?? []) announce(frameOf({ kind }));
    }
    return answer;
  };
}

/**
 * True when a frame about a decision must not reach this actor: `GET /decisions` is an operator's, and a decision taken
 * in a private chat is its opener's. A decision crew does not hold cannot be checked, so nobody hears of it.
 */
export function decisionFrameHidden(
  deps: { authMode: () => string; record: (id: string) => DecisionRecord | null; visible: (record: DecisionRecord, actorId: string | null) => boolean },
  frame: CoreEvent,
  actor: Pick<Actor, 'id' | 'trust'> | undefined,
): boolean {
  if (frame.type !== 'decisionChanged' || deps.authMode() !== 'required') return false;
  if (actor === undefined || !trustAtLeast(actor as Actor, 'operator')) return true;
  const id = (frame as { id?: unknown }).id;
  const record = typeof id === 'string' ? deps.record(id) : null;
  return record === null || !deps.visible(record, actor.id);
}
