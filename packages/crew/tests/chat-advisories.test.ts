import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { ChatAdvisories, registerChatAdvisories } from '../src/api/chat-advisories.js';
import type { Actor, ChatTranscriptRecord } from '../src/core/types.js';

const dirs: string[] = [];
const apps: ReturnType<typeof Fastify>[] = [];
const headers = { authorization: 'Bearer test-owner' };
const route = '/api/v1/conversations/parent/advisories';

function setup(file?: string) {
  if (file === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'wicked-advisory-'));
    dirs.push(dir);
    file = join(dir, 'advisories.json');
  }
  const app = Fastify();
  apps.push(app);
  const calls: Array<{ operation: string; body: unknown }> = [];
  const state = { instance: 'session-1', launch: true, moveDuringLaunch: false, appVersion: 2,
    messages: [] as ChatTranscriptRecord[] };
  const actorOf = ({ headers: request }: FastifyRequest): Actor => ({
    id: request.authorization === 'Bearer test-owner' ? 'owner' : 'other',
    kind: request.authorization === 'Bearer agent' ? 'agent' : 'human', trust: 'operator',
  } as Actor);

  app.post('/api/v1/chats', async (req, reply) => {
    expect(req.headers.authorization).toBe(headers.authorization);
    calls.push({ operation: 'open', body: req.body });
    return reply.code(201).send({ chatId: (req.body as { chatId: string }).chatId, seats: [{ cliKey: 'codex', ok: true }] });
  });
  app.post('/api/v1/chats/:thread/messages', async (req, reply) => {
    expect(req.headers.authorization).toBe(headers.authorization);
    calls.push({ operation: 'send', body: req.body });
    if (state.moveDuringLaunch) state.instance = 'session-2';
    return state.launch ? reply.code(202).send({ runId: 'analysis-run', turnId: 'analysis-turn' }) : reply.code(409).send({});
  });
  app.delete('/api/v1/chats/:thread', async (req) => {
    expect(req.headers.authorization).toBe(headers.authorization);
    calls.push({ operation: 'discard', body: req.params });
    return { ok: true };
  });
  registerChatAdvisories(app, {
    store: new ChatAdvisories(file),
    actorOf,
    conversation: (actor, id) => actor.id === 'owner' && ['root', 'parent'].includes(id) ? {
      id: 'root', instance: state.instance, projectId: 'harbor', kind: 'project',
    } : null,
    messages: (actor, id, instance) => {
      expect({ actor: actor.id, id, instance }).toEqual({ actor: 'owner', id: 'parent', instance: state.instance });
      return state.messages;
    },
    artifact: async (_actor, _source, _project, requested) => requested?.slug === 'elsewhere' ? null : {
      kind: 'app', ref: 'apps/weekly-review', text: '{"version":2,"pages":["Week"]}', version: 2,
    },
    appVersion: () => state.appVersion,
  });
  return { app, calls, file, state };
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('conversation advisory preview', () => {
  it('carries recent visible turns into a fresh advisor without granting workspace access', async () => {
    const { app, calls, state } = setup();
    state.messages = [
      ...Array.from({ length: 12 }, (_, at): ChatTranscriptRecord =>
        ({ at, turnId: String(at), kind: 'user', text: `Past question ${at}`, seats: ['claude'] })),
      { at: 12, turnId: 'tech', kind: 'seat', cliKey: 'claude', text: 'Provider diagnostics', ok: false, usage: null },
      { at: 13, turnId: '11', kind: 'seat', cliKey: 'claude', text: 'Markup.escape calls cls(rv).', ok: true, usage: null },
    ];
    const response = await app.inject({ method: 'POST', url: route, headers,
      payload: { seat: 'codex', question: 'Which method was discussed earlier?' } });
    expect(response.statusCode).toBe(201);
    expect(response.json().advisory.inputs.at(-1)).toEqual({
      kind: 'transcript', ref: 'parent', sha256: expect.stringMatching(/^[a-f\d]{64}$/),
    });
    expect(calls[0]?.body).toMatchObject({ scopeKind: 'none', clis: ['codex'], primary: 'codex' });
    const text = (calls[1]?.body as { text: string }).text;
    expect(text).toContain('Markup.escape calls cls(rv).');
    expect(text).toContain('Which method was discussed earlier?');
    expect(text).not.toContain('Past question 0');
    expect(text).not.toContain('Provider diagnostics');
  });

  it('launches a read-only child, records input versions and reopens by the owner and conversation root', async () => {
    const { app, calls, file } = setup();
    const response = await app.inject({ method: 'POST', url: route, headers, payload: { seat: 'codex', question: 'What is missing?' } });
    expect(response.statusCode).toBe(201);
    const { advisory } = response.json();
    expect(advisory).toMatchObject({ record: 'advisory', kind: 'advisory', counted: false, conversationId: 'root', source: 'parent',
      runId: 'analysis-run', turnId: 'analysis-turn', workflow: 'analyze', advisor: { seat: 'codex', model: null, modelSource: 'unknown' },
      inputs: [{ kind: 'scope', ref: 'root', sha256: expect.stringMatching(/^[a-f\d]{64}$/) },
        { kind: 'app', ref: 'apps/weekly-review', version: 2, sha256: expect.stringMatching(/^[a-f\d]{64}$/) }],
    });
    expect(calls).toEqual([
      { operation: 'open', body: { chatId: advisory.thread, scopeKind: 'none', workflow: 'analyze', clis: ['codex'], primary: 'codex' } },
      { operation: 'send', body: { text: expect.stringContaining('"pages":["Week"]'), targets: ['codex'] } },
    ]);
    const { app: reopened, state } = setup(file);
    const list = await reopened.inject({ method: 'GET', url: '/api/v1/conversations/root/advisories', headers });
    expect(list.json()).toEqual({ advisory: [{ ...advisory, stale: false }] });
    state.appVersion = 3;
    const stale = await reopened.inject({ method: 'GET', url: '/api/v1/conversations/root/advisories', headers });
    expect(stale.json()).toEqual({ advisory: [{ ...advisory, stale: true }] });
    const hidden = await reopened.inject({ method: 'GET', url: route, headers: { authorization: 'Bearer other' } });
    expect(hidden.statusCode).toBe(404);
    const stored = new ChatAdvisories(file);
    expect(stored.list('other', 'root')).toEqual([]);
    expect(stored.isThread('owner', advisory.thread)).toBe(true);
  });

  it('refuses an agent, another person and an out-of-conversation App before any child work', async () => {
    const { app, calls } = setup();
    const payload = { seat: 'codex', question: 'Continue with an opinion.' };
    const agent = await app.inject({ method: 'POST', url: route, headers: { authorization: 'Bearer agent' }, payload });
    expect(agent.statusCode).toBe(403);
    const other = await app.inject({ method: 'POST', url: route, headers: { authorization: 'Bearer other' }, payload });
    expect(other.statusCode).toBe(404);
    const outside = await app.inject({ method: 'POST', url: route, headers, payload: { ...payload, app: { slug: 'elsewhere', version: 2 } } });
    expect(outside.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it.each(['refused launch', 'replaced parent'])('discards the child without recording an opinion on %s', async (failure) => {
    const { app, calls, state } = setup();
    state.launch = failure !== 'refused launch';
    state.moveDuringLaunch = failure === 'replaced parent';
    const response = await app.inject({ method: 'POST', url: route, headers, payload: { seat: 'codex', question: 'What is missing?' } });
    expect(response.statusCode).toBe(409);
    expect(calls.map(({ operation }) => operation)).toEqual(['open', 'send', 'discard']);
    const list = await app.inject({ method: 'GET', url: route, headers });
    expect(list.json()).toEqual({ advisory: [] });
  });
});
