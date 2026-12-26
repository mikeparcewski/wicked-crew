// ws output boundary (G17): the audience of a frame is derived from EVERY run or chat id it names, at any depth.
import { describe, expect, it } from 'vitest';
import { frameHiddenFrom, frameRefs, type ChatRunPrivacyDeps } from '../src/api/chat-run-privacy.js';

const PRIV = '11111111-1111-4111-8111-111111111111';      // maria's private chat run
const PRIV_CHAT = '22222222-2222-4222-8222-222222222222';  // maria's chat
const SHARED = '33333333-3333-4333-8333-333333333333';    // an explicit shared job
const CAMPAIGN = 'camp1:n1:a1';                            // an engine campaign node run
const SAM_PRIV = '44444444-4444-4444-8444-444444444444';  // sam's private run
const SAM_CHAT = 'sam-chat';
const TEXT = 'the private request text';

function deps(over: { mode?: string; unreadable?: boolean; storeNull?: boolean } = {}): ChatRunPrivacyDeps {
  const askPath = new Set([PRIV, SAM_PRIV]);
  const chatOf = new Map([[PRIV, PRIV_CHAT], [SAM_PRIV, SAM_CHAT]]);
  const owner = new Map([[PRIV_CHAT, 'maria'], [SAM_CHAT, 'sam']]);
  return {
    authMode: () => over.mode ?? 'required',
    runTimingIndex: {
      isAskPath: (id: string) => askPath.has(id), chatIdFor: (id: string) => chatOf.get(id),
      hasLaunchRecord: (id: string) => id === SHARED || askPath.has(id), launchHistoryIsUnreadable: () => over.unreadable === true,
      isSharedJobLaunch: (id: string) => id === SHARED, isDirectJobLaunch: () => false, chatWorkflowOf: () => undefined,
    } as never,
    chatHistory: () => over.storeNull === true ? null : ({
      ownedBy: (id: string, actor: string | null) => actor !== null && owner.get(id) === actor,
      has: (id: string) => owner.has(id),
      privateRunMark: (id: string) => (askPath.has(id) ? { chatId: chatOf.get(id)! } : 'none'),
    }),
  };
}

const team = (type: string, runId: string, extra: Record<string, unknown> = {}) => ({ type: 'teamEvent', event: { event_id: 1, event_type: `wicked.team.${type}`, payload: { run_id: runId, ...extra } }, project_id: 'p1' });
const PRIVATE_FRAMES: Array<[string, unknown]> = [
  ['teamEvent path.started', team('path.started', PRIV, { request: TEXT })], ['teamEvent plan.proposed', team('plan.proposed', PRIV, { steps: [{ instructions: TEXT }] })],
  ['teamEvent plan.accepted', team('plan.accepted', PRIV)], ['teamEvent step.claimed', team('step.claimed', PRIV)], ['teamEvent ledger.folded', team('ledger.folded', PRIV, { summary: TEXT })],
  ['teamEvent step.completed', team('step.completed', PRIV, { output: 'answer' })], ['teamEvent member.joined', team('member.joined', PRIV)], ['teamEvent path.ended', team('path.ended', PRIV)],
  ['interactiveEvent nested payload', { type: 'interactiveEvent', event: { event_type: 'x', payload: { chat_id: PRIV_CHAT, text: TEXT } } }],
  ['projectActivity nested payload', { type: 'projectActivity', project_id: 'p1', payload: { run_id: PRIV, text: TEXT } }],
  ['runChained from', { type: 'runChained', session: SHARED, from: PRIV, workflow: 'distill-learnings' }],
  ['mcpCallCompleted record', { type: 'mcpCallCompleted', record: { session: PRIV, args: TEXT } }],
  ['unitOutputDelta top level', { type: 'unitOutputDelta', session: PRIV, ord: 0, text: TEXT }],
  ['chatReply top level', { type: 'chatReply', chat: PRIV_CHAT, text: TEXT }],
  ['membership member.ref run', { type: 'x', member: { kind: 'crew.run', ref: PRIV } }], ['membership member.ref chat', { type: 'x', member: { kind: 'crew.chat', ref: PRIV_CHAT } }],
  ['uuid only inside free text', { type: 'note', message: `done with ${PRIV} for now` }], ['chat uuid inside free text', { type: 'note', message: `chat ${PRIV_CHAT}` }],
  ['array of nested events', { type: 'batch', events: [{ payload: { items: [{ session: PRIV }] } }] }],
  ['camelCase keys', { type: 'x', data: { runId: PRIV, conversationId: PRIV_CHAT } }],
];
const OPEN_FRAMES: Array<[string, unknown]> = [
  ['shared job teamEvent', team('plan.proposed', SHARED, { steps: [{ instructions: 'shared job text' }] })], ['shared job unit frame', { type: 'unitCompleted', session: SHARED }],
  ['campaign node run', team('path.started', CAMPAIGN)], ['org level project activity', { type: 'projectActivity', project_id: 'p1', payload: { note: 'org' } }],
  ['a rule taken out of force, whoever\'s decision it came from', { type: 'sharedChanged', kind: 'rule', id: 'proposal:p1' }],
  ['presence / members without ids', { type: 'teamEvent', event: { event_type: 'wicked.team.member.joined', payload: { seat: 'claude' } } }], ['plain frame', { type: 'health' }],
];

describe('frameHiddenFrom: the owner reads her private frames, nobody else does, shared and org frames are untouched', () => {
  for (const [name, frame] of PRIVATE_FRAMES) {
    it(`private: ${name}`, () => {
      const d = deps();
      expect(frameHiddenFrom(d, frame, 'maria'), 'owner').toBe(false);
      for (const [who, actor] of [['operator', 'sam'], ['observer', 'watcher'], ['admin', 'root'], ['anonymous', null], ['no person', undefined]] as const) expect(frameHiddenFrom(d, frame, actor), who).toBe(true);
    });
  }
  for (const [name, frame] of OPEN_FRAMES) {
    it(`open: ${name}`, () => { const d = deps(); for (const actor of ['maria', 'sam', 'watcher', 'root', null] as const) expect(frameHiddenFrom(d, frame, actor), String(actor)).toBe(false); });
  }
  it('a frame naming a private run of someone else AND a shared job is hidden from the third party, kept for the run owner', () => {
    const f = { type: 'x', a: { session: SHARED }, b: { run_id: SAM_PRIV } };
    expect(frameHiddenFrom(deps(), f, 'maria')).toBe(true); expect(frameHiddenFrom(deps(), f, 'sam')).toBe(false);
  });
  it('fails closed: unreadable launch history or an absent chat store hides private-looking frames, local mode never filters', () => {
    expect(frameHiddenFrom(deps({ storeNull: true }), team('path.started', PRIV), 'maria')).toBe(true);
    expect(frameHiddenFrom(deps({ unreadable: true }), team('path.started', 'unknown-run-without-record'), 'sam')).toBe(true);
    expect(frameHiddenFrom(deps({ unreadable: true }), team('path.started', CAMPAIGN), 'sam')).toBe(false);
    for (const [, frame] of PRIVATE_FRAMES) for (const actor of ['maria', 'sam', null] as const) expect(frameHiddenFrom(deps({ mode: 'off' }), frame, actor)).toBe(false);
  });
  it('a frame too large or deep to scan is dropped (unprovable) and one scan is memoised per frame object', () => {
    let deep: Record<string, unknown> = { session: SHARED }; for (let i = 0; i < 30; i++) deep = { n: deep };
    expect(frameHiddenFrom(deps(), deep, 'maria')).toBe(true);
    const wide = { type: 'x', items: Array.from({ length: 6000 }, (_, i) => ({ i })) };
    expect(frameHiddenFrom(deps(), wide, 'maria')).toBe(true);
    const f = team('path.started', PRIV); expect(frameRefs(f)).toBe(frameRefs(f));
  });
});
