// DC-S4a — the decision ledger, the one landing path and the structured hosts, driven through the
// real routes (Fastify inject) with a mock engine and an in-memory estate review queue.
//
// Acceptance (DES-decision-capture §9 S4a): under `required` a gate note "always X" from a human
// token auto-remembers in P with ORIGIN; an agent token records nothing; auth=off → offer, never
// auto; a forged payload → no ORIGIN; `/decisions` GET is operator+; no words on the bus.

import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AuditLog } from '../src/api/audit.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { GateCache } from '../src/api/gate-cache.js';
import { registerRoutes, type RegisteredRoutes } from '../src/api/routes.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { ConformanceRule, DecisionView } from '../src/core/types.js';
import { DecisionLedger } from '../src/decisions/ledger.js';
import { DecisionService, newDecisionId } from '../src/decisions/land.js';
import type { DecisionRecord } from '../src/decisions/types.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import { withRunViews } from './support/run-views.js';

interface Proposal {
  id: string;
  kind_type: string;
  payload: Record<string, unknown>;
  facets: Record<string, string>;
  state: 'pending' | 'approved' | 'rejected';
}

function estateQueue() {
  const proposals = new Map<string, Proposal>();
  let n = 0;
  const tool = vi.fn(async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    switch (name) {
      case 'proposal.submit': {
        n += 1;
        const id = `p${n}`;
        proposals.set(id, {
          id,
          kind_type: String(args.kind_type),
          payload: args.payload as Record<string, unknown>,
          facets: (args.facets ?? {}) as Record<string, string>,
          state: 'pending',
        });
        return { id };
      }
      case 'proposal.approve': {
        const p = proposals.get(String(args.id));
        if (p === undefined || p.state !== 'pending') throw new Error(`no pending proposal ${String(args.id)}`);
        p.state = 'approved';
        return p.kind_type.startsWith('policy:')
          ? { outcome: 'handed_off', payload: p.payload }
          : { outcome: 'promoted', active_id: `m-${p.id}` };
      }
      case 'proposal.reject': {
        const p = proposals.get(String(args.id));
        if (p === undefined) throw new Error('unknown proposal');
        p.state = 'rejected';
        return { ok: true };
      }
      case 'proposal.list': {
        const state = args.state as string | undefined;
        return { proposals: [...proposals.values()].filter((p) => state === undefined || p.state === state) };
      }
      default:
        throw new Error(`unexpected estate tool ${name}`);
    }
  });
  return { proposals, tool };
}

function runView(id: string) {
  return {
    session: {
      id,
      workflow_id: 'bug',
      problem: 'p',
      entity_mode: 'shared',
      collection_scope: null,
      clis: ['claude'],
      status: 'awaiting_human',
      human_confirm: 'all',
      unit_ix: 0,
      attempt: 0,
      workdir: null,
      repo_ref: null,
      extra_write_roots: [],
      archived_at: null,
      archive_note: null,
    },
    // The engine writes each unit's gate; an agent's approve is judged by it (crew#1323).
    units: [{ id: 'u0', ord: 0, status: 'pending', role: 'neutral', phase: 'x', task: 't', cli_key: 'claude', depends_on: [], gate: 'auto' }],
  };
}

interface Harness {
  app: FastifyInstance;
  registered: RegisteredRoutes;
  service: DecisionService;
  ledger: DecisionLedger;
  dir: string;
  estate: ReturnType<typeof estateQueue>;
  rules: Map<string, ConformanceRule>;
  adapter: Record<string, ReturnType<typeof vi.fn>>;
  emitted: Array<{ type: string; payload: Record<string, unknown>; key: string }>;
  frames: unknown[];
  elicitations: ElicitationCache;
}

const harnesses: Harness[] = [];

async function harness(opts: { authMode?: 'off' | 'required'; mode?: 'off' | 'ledger' | 'on'; dir?: string; inForce?: ConformanceRule[]; dropProject?: boolean; audit?: AuditLog } = {}): Promise<Harness> {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'crew-decisions-'));
  const rules = new Map<string, ConformanceRule>();
  for (const r of opts.inForce ?? []) rules.set(r.id, r);
  const adapter = {
    sessionsDetail: vi.fn(async () => [runView('r1'), runView('r2')]),
    sessions: vi.fn(async () => ['r1', 'r2']),
    listRepos: vi.fn(async () => []),
    confirmGate: vi.fn(async () => 'executing'),
    injectWorkerMessage: vi.fn(async () => undefined),
    resolveElicitation: vi.fn(async () => undefined),
    steeringSupported: vi.fn(() => true),
    projectRulesSupported: vi.fn(() => true),
    upsertConformanceRule: vi.fn(async (rule: ConformanceRule) => {
      const stored: ConformanceRule = { ...rule, targets: { ...rule.targets } };
      if (opts.dropProject === true) delete stored.targets.project;
      rules.set(rule.id, stored);
    }),
    readConformanceRule: vi.fn(async (id: string) => rules.get(id) ?? null),
    retireConformanceRule: vi.fn(async (id: string) => {
      const r = rules.get(id);
      if (r !== undefined) rules.set(id, { ...r, retired: true });
      return r !== undefined;
    }),
    listConformanceRules: vi.fn(async () => [...rules.values()]),
    projectList: vi.fn(async () => [{ id: 'kestrel', name: 'Kestrel' }, { id: 'heron', name: 'Heron' }]),
    considerRules: vi.fn(async (q: { projects?: string[] }) => ({
      in_force: [...rules.values()].filter(
        (r) => r.retired !== true && (r.targets.project === undefined || (q.projects ?? []).includes(r.targets.project)),
      ),
      set_aside: [],
    })),
  };
  const estate = estateQueue();
  const index = new MembershipIndex();
  index.set('r1', 'kestrel');
  index.set('r2', 'heron');
  const emitted: Harness['emitted'] = [];
  const frames: unknown[] = [];
  const elicitations = new ElicitationCache();
  const ledger = new DecisionLedger(join(dir, 'decisions'));
  const app = Fastify({ logger: false });
  app.decorateRequest('actor', null as unknown as never);
  app.addHook('onRequest', async (req) => {
    const h = req.headers['x-actor'];
    if (typeof h === 'string') {
      const [kind, trust] = h.split(':');
      (req as unknown as { actor: unknown }).actor = { id: `${kind}-1`, kind, trust };
    }
  });
  const registered = registerRoutes(
    app,
    withRunViews(adapter as unknown as CoreAdapter),
    new GateCache(),
    elicitations,
    { bus: null, index, log: () => undefined },
    { audit: opts.audit ?? AuditLog.noop(), authMode: opts.authMode ?? 'required' },
    {
      callEstateTool: estate.tool as (t: string, a: Record<string, unknown>) => Promise<unknown>,
      decisionLedger: ledger,
      decisionsMode: opts.mode ?? 'on',
      decisionsEmit: async (type, payload, key) => {
        emitted.push({ type, payload, key });
        return true;
      },
      broadcast: (frame) => frames.push(frame),
    },
  );
  await app.ready();
  const h: Harness = { app, registered, service: registered.decisions!, ledger, dir, estate, rules, adapter, emitted, frames, elicitations };
  harnesses.push(h);
  return h;
}

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.app.close();
    rmSync(h.dir, { recursive: true, force: true });
  }
});

const HUMAN = { 'x-actor': 'human:operator' };
const AGENT = { 'x-actor': 'agent:operator' };
const OBSERVER = { 'x-actor': 'human:observer' };
const ALWAYS = 'always run the repo checks before a walkthrough';
/** The same kind of rule, naming the run's project (kestrel): its reach is that project. */
const ALWAYS_KESTREL = 'always run the kestrel checks before a walkthrough';

async function gateNote(h: Harness, run: string, amend: string, headers: Record<string, string> = HUMAN): Promise<void> {
  const res = await h.app.inject({ method: 'POST', url: `/api/v1/runs/${run}/gate`, headers, payload: { approve: true, amend } });
  expect(res.statusCode, res.body).toBe(200);
  await h.service.idle();
}

async function list(h: Harness, headers: Record<string, string> = HUMAN, q = ''): Promise<DecisionView[]> {
  const res = await h.app.inject({ method: 'GET', url: `/api/v1/decisions${q}`, headers });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { decisions: DecisionView[] }).decisions;
}

describe('DC-S4a structured hosts → ledger → one landing path', () => {
  // A decision's own queue entry: its lifecycle is told to the people who may read the decision, not to the team.
  const heard = (h: Harness): unknown[] => h.frames.filter((f) => (f as { type: string }).type === 'sharedChanged').splice(0);
  const taken = (h: Harness, origin: Record<string, unknown>, over: Record<string, unknown> = {}): DecisionRecord => {
    const record = {
      op: 'record', v: 1, id: newDecisionId(), at: Date.now(), project_id: 'kestrel', host: 'chat',
      origin: { actor: { id: 'human-1', kind: 'human', trust: 'operator' }, auth_mode: 'required', words: 'w', message_sha256: 'x', proposal: null, words_source: 'typed', redacted: false, ...origin },
      labels: { deterministic: { template: null, exclusions: [], dgc: { durable: true, general: true, checkable: true }, recurrence: { count: 0, first_at: 0, projects: [] } } },
      derived: { statement: 'always run the kestrel checks', polarity: 'do', key: 'k', scope: 'project', steering_type: 'testing' }, route: 'offer', ...over,
    } as unknown as DecisionRecord;
    h.ledger.appendRecord(record);
    return record;
  };
  const ME = { id: 'human-1', kind: 'human', trust: 'operator' } as const;

  it('a private chat\'s decision tells the team nothing while it is filed, dismissed, matched to a rule or withdrawn', async () => {
    const h = await harness();
    const dismissed = taken(h, { chat_id: 'c1' });
    await h.service.offer(dismissed);
    await h.service.dismiss(dismissed.id, ME, 'one-off');
    const same = taken(h, { chat_id: 'c1' }, { route: 'maybe-restated', rule_ref: 'r-old' });
    await h.service.offer(same);
    await h.service.same(same.id, ME, true);
    // Turned down from the review queue, linked to its decision or (a crash before the link was written) not yet.
    const queued = taken(h, { chat_id: 'c1' });
    const pid = await h.service.offer(queued);
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${pid}/reject`, headers: HUMAN })).statusCode).toBe(200);
    const unlinked = taken(h, { chat_id: 'c1' });
    const { id: loose } = (await h.estate.tool('proposal.submit', { kind_type: 'policy:testing', payload: { rule: 'x', decision: { id: unlinked.id } }, facets: {} })) as { id: string };
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${loose}/reject`, headers: HUMAN })).statusCode).toBe(200);
    expect(heard(h)).toEqual([]);
  });

  it('a private chat\'s decision that becomes a rule for the team is announced, without naming it', async () => {
    const h = await harness();
    const d = taken(h, { chat_id: 'c1' });
    await h.service.offer(d);
    expect(heard(h)).toEqual([]);
    await h.service.remember(d.id, ME, { how: 'chip' });
    expect(heard(h)).toEqual([{ type: 'sharedChanged', kind: 'proposal' }]);
  });

  it('a decision taken at a job\'s gate names the job, so the job\'s own readers hear of its queue entry', async () => {
    const h = await harness();
    const d = taken(h, { run_id: 'r1' });
    await h.service.offer(d);
    await h.service.dismiss(d.id, ME, 'one-off');
    expect(heard(h)).toEqual([{ type: 'sharedChanged', kind: 'proposal', run_id: 'r1' }, { type: 'sharedChanged', kind: 'proposal', run_id: 'r1' }]);
  });

  // A landing puts the rule in force before estate confirms: turning the decision down afterwards takes a live rule from
  // everyone, and their pages show it as active until they hear.
  const live = (h: Harness, pid: string, over: Partial<ConformanceRule> = {}): string => {
    const id = `proposal:${pid}`;
    h.rules.set(id, { id, rule_type: 'policy', statement: 's', severity: 'warn', confidence: 1, targets: {}, provenance: { source: 'chat', source_kinds: ['doc'] }, ...over } as unknown as ConformanceRule);
    return id;
  };
  const ruleOut = (id: string): unknown => ({ type: 'sharedChanged', kind: 'rule', id });

  it('a landing estate did not confirm, then dismissed: the team hears that the rule is out, and only that', async () => {
    const h = await harness();
    const d = taken(h, { chat_id: 'c1' });
    const pid = await h.service.offer(d);
    const plain = h.estate.tool.getMockImplementation()!;
    h.estate.tool.mockImplementation(async (name, args) => { if (name === 'proposal.approve') throw new Error('store locked'); return plain(name, args); });
    await expect(h.service.remember(d.id, ME, { how: 'chip' })).rejects.toThrow('did not confirm');
    expect(h.rules.get(`proposal:${pid}`)?.retired).not.toBe(true);
    h.frames.length = 0;
    await h.service.dismiss(d.id, ME, 'one-off');
    expect(h.rules.get(`proposal:${pid}`)?.retired).toBe(true);
    expect(heard(h)).toEqual([ruleOut(`proposal:${pid}`)]);
  });

  it('matched to an existing rule, or turned down from the queue, with its rule already live: the same', async () => {
    const h = await harness();
    const same = taken(h, { chat_id: 'c1' }, { route: 'maybe-restated', rule_ref: 'r-old' });
    const first = live(h, await h.service.offer(same));
    const queued = taken(h, { chat_id: 'c1' });
    const second = live(h, await h.service.offer(queued));
    await h.service.same(same.id, ME, true);
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${second.slice('proposal:'.length)}/reject`, headers: HUMAN })).statusCode).toBe(200);
    expect(heard(h)).toEqual([ruleOut(first), ruleOut(second)]);
    // An ordinary policy proposal turned down with its rule live: the queue and the rules both changed for the team.
    const { id } = (await h.estate.tool('proposal.submit', { kind_type: 'policy:testing', payload: { rule: 'x' }, facets: {} })) as { id: string };
    const third = live(h, id);
    h.frames.length = 0;
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${id}/reject`, headers: HUMAN })).statusCode).toBe(200);
    expect(heard(h)).toEqual([{ type: 'sharedChanged', kind: 'proposal' }, ruleOut(third)]);
  });

  it('no rule, one already out, or one that could not be taken out: nobody is told a rule left', async () => {
    const h = await harness();
    const none = taken(h, { chat_id: 'c1' });
    await h.service.offer(none);
    await h.service.dismiss(none.id, ME, 'one-off');
    const out = taken(h, { chat_id: 'c1' });
    live(h, await h.service.offer(out), { retired: true } as Partial<ConformanceRule>);
    await h.service.dismiss(out.id, ME, 'one-off');
    const stuck = taken(h, { chat_id: 'c1' });
    live(h, await h.service.offer(stuck));
    h.adapter['retireConformanceRule']!.mockRejectedValueOnce(new Error('store busy'));
    await expect(h.service.dismiss(stuck.id, ME, 'one-off')).rejects.toThrow('could not be retired');
    expect(heard(h)).toEqual([]);
  });

  it('a widening estate did not confirm: its rule was live, so the team hears it is out; the narrower rules stay', async () => {
    const h = await harness();
    const one = taken(h, { chat_id: 'c1' });
    const two = taken(h, { chat_id: 'c1' }, { project_id: 'heron' });
    for (const d of [one, two]) await h.service.remember(d.id, ME, { how: 'chip' });
    const kept = [...h.rules.keys()];
    const plain = h.estate.tool.getMockImplementation()!;
    h.estate.tool.mockImplementation(async (name, args) => { if (name === 'proposal.approve') throw new Error('store locked'); return plain(name, args); });
    h.frames.length = 0;
    await expect(h.service.widen(one.id, ME)).rejects.toThrow('refused the widening after its rule landed');
    const successor = [...h.rules.keys()].find((id) => !kept.includes(id))!;
    expect(h.rules.get(successor)?.retired).toBe(true);
    for (const id of kept) expect(h.rules.get(id)?.retired, id).not.toBe(true);
    expect(heard(h)).toEqual([ruleOut(successor)]);
  });

  it('a rule a new one replaces is announced as out once it is', async () => {
    const old = { id: 'r-old', rule_type: 'policy', statement: 'old', severity: 'warn', confidence: 1, targets: {}, provenance: { source: 'chat', source_kinds: ['doc'] } } as unknown as ConformanceRule;
    const h = await harness({ inForce: [old] });
    const d = taken(h, { chat_id: 'c1' }, { route: 'conflict', rule_ref: 'r-old' });
    await h.service.remember(d.id, ME, { how: 'chip' });
    expect(heard(h)).toEqual([ruleOut('r-old'), { type: 'sharedChanged', kind: 'proposal' }]);
  });

  it('an ordinary proposal turned down is still announced to the team', async () => {
    const h = await harness();
    const { id } = (await h.estate.tool('proposal.submit', { kind_type: 'memory', payload: { content: 'x' }, facets: {} })) as { id: string };
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${id}/reject`, headers: HUMAN })).statusCode).toBe(200);
    expect(heard(h)).toEqual([{ type: 'sharedChanged', kind: 'proposal' }]);
  });

  it('a gate answer that asks for nothing more is announced once it is recorded, by id only', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'looks fine to me');
    const [d] = await list(h);
    expect(d!.state).toBe('recorded');
    const said = h.frames.filter((f) => (f as { type: string }).type === 'decisionChanged');
    expect(said).toEqual([{ type: 'decisionChanged', id: d!.id, state: 'recorded', project_id: d!.project_id }]);
  });

  it('under required, a human gate note "always X" auto-remembers for EVERY project (reach operator) with ORIGIN', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS);
    const [d] = await list(h);
    expect(d).toMatchObject({
      project_id: 'kestrel',
      host: 'gate',
      route: 'auto',
      state: 'remembered',
      how: 'auto',
      rule_id: 'proposal:p1',
      proposal_id: 'p1',
      origin: { actor: { id: 'human-1', kind: 'human', trust: 'operator' }, auth_mode: 'required', run_id: 'r1', words: ALWAYS, words_source: 'typed', redacted: false, choice: 'approve' },
      derived: { statement: 'Always run the repo checks before a walkthrough.', scope: 'everywhere', steering_type: 'testing', template: 'T1-always' },
    });
    const rule = h.rules.get('proposal:p1')!;
    // The operator's own rule is theirs everywhere: no project pins it (operator 2026-10-17).
    expect(rule.targets.project).toBeUndefined();
    expect(rule.provenance).toEqual({ source: 'proposal', ref: 'proposal:p1', source_kinds: ['operator-words'] });
    expect(rule.severity).toBe('warn');
    expect(rule.effect).toBeUndefined();
    // The payload estate holds carries only the decision id and the reach beside the rule text.
    expect(h.estate.proposals.get('p1')!.payload).toEqual({ rule: 'Always run the repo checks before a walkthrough.', severity: 'warn', capture: 'decision', decision: { id: d!.id }, reach: 'operator' });
    expect(h.estate.proposals.get('p1')!.facets).toEqual({});
  });

  it('a rule whose words name the run\'s project lands for that project (reach project)', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS_KESTREL);
    const [d] = await list(h);
    expect(d).toMatchObject({ state: 'remembered', derived: { scope: 'project' } });
    expect(h.rules.get('proposal:p1')!.targets.project).toBe('kestrel');
    expect(h.estate.proposals.get('p1')!.payload).toMatchObject({ reach: 'project' });
    expect(h.estate.proposals.get('p1')!.facets).toEqual({ project: 'kestrel' });
    expect(h.frames).toContainEqual({ type: 'decisionChanged', id: d!.id, state: 'remembered', rule_id: 'proposal:p1', project_id: 'kestrel' });
  });

  it('an agent token records nothing (and lands nothing)', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS, AGENT);
    expect(await list(h)).toEqual([]);
    expect(h.adapter.upsertConformanceRule).not.toHaveBeenCalled();
    expect(h.estate.tool).not.toHaveBeenCalled();
  });

  it('auth=off records as the local operator but only OFFERS — never auto', async () => {
    const h = await harness({ authMode: 'off' });
    await gateNote(h, 'r1', ALWAYS, {});
    const [d] = await list(h, {});
    expect(d).toMatchObject({ route: 'offer', state: 'offered', proposal_id: 'p1', origin: { auth_mode: 'off', actor: { id: 'local', kind: 'human' } } });
    expect(h.adapter.upsertConformanceRule).not.toHaveBeenCalled();
    expect(h.estate.proposals.get('p1')!.state).toBe('pending');
  });

  it('GET /decisions is operator+ (an observer is refused); writes refuse an agent with 403', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    expect((await h.app.inject({ method: 'GET', url: '/api/v1/decisions', headers: OBSERVER })).statusCode).toBe(403);
    const [d] = await list(h);
    expect(d!.state).toBe('offered');
    for (const headers of [AGENT, OBSERVER]) {
      const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/remember`, headers, payload: {} });
      expect(res.statusCode).toBe(403);
    }
    expect(h.adapter.upsertConformanceRule).not.toHaveBeenCalled();
  });

  it('the chip: Remember with an edit lands the edited rule; ORIGIN keeps the original words', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    const [d] = await list(h);
    const res = await h.app.inject({
      method: 'POST',
      url: `/api/v1/decisions/${d!.id}/remember`,
      headers: HUMAN,
      // The person narrows the reach to this project at Remember.
      payload: { statement: 'Rebase onto main before asking for any review.', scope: 'project' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ rule_id: 'proposal:p1', proposal_id: 'p1', project: 'kestrel' });
    expect(h.rules.get('proposal:p1')!.statement).toBe('Rebase onto main before asking for any review.');
    const [after] = await list(h);
    expect(after).toMatchObject({ state: 'remembered', how: 'chip', edits: { statement: 'Rebase onto main before asking for any review.' }, origin: { words: 'rebase onto main before requesting review' } });
  });

  it('Needs You: approving the decision\'s proposal lands through remember(); rejecting it dismisses the decision (B12)', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    await gateNote(h, 'r2', 'prefer small focused PRs over large batches');
    const decisions = await list(h);
    const rebase = decisions.find((d) => d.origin.run_id === 'r1')!;
    const prefer = decisions.find((d) => d.origin.run_id === 'r2')!;
    const ok = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${rebase.proposal_id}/approve`, headers: HUMAN });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ outcome: 'handed_off', landing: { outcome: 'landed', ruleId: `proposal:${rebase.proposal_id}`, reach: 'operator' } });
    expect((ok.json() as { landing: { project?: string } }).landing.project).toBeUndefined();
    expect(h.rules.get(`proposal:${rebase.proposal_id}`)!.provenance.source_kinds).toEqual(['operator-words']);
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${prefer.proposal_id}/approve`, headers: AGENT })).statusCode).toBe(403);
    const rej = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${prefer.proposal_id}/reject`, headers: HUMAN });
    expect(rej.statusCode, rej.body).toBe(200);
    const states = Object.fromEntries((await list(h)).map((d) => [d.origin.run_id, [d.state, d.how ?? null]]));
    expect(states).toEqual({ r1: ['remembered', 'needs-you'], r2: ['dismissed', null] });
  });

  it('crew#1261: a person rejecting a decision\'s proposal, or dismissing the decision, is on record as their rejection', async () => {
    const auditDir = mkdtempSync(join(tmpdir(), 'crew-decisions-audit-'));
    try {
      const audit = new AuditLog(join(auditDir, 'audit.log'), () => undefined);
      const h = await harness({ audit });
      await gateNote(h, 'r1', 'rebase onto main before requesting review');
      await gateNote(h, 'r2', 'prefer small focused PRs over large batches');
      const [a, b] = await list(h);
      expect((await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${a!.proposal_id}/reject`, headers: HUMAN })).statusCode).toBe(200);
      expect((await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${b!.id}/dismiss`, headers: HUMAN, payload: { reason: 'one-off' } })).statusCode).toBe(200);
      await audit.flush();
      const lines = (await audit.readAll({ action: 'proposal.decided' })).map((e) => [e.detail?.['proposalId'], e.detail?.['by'], e.detail?.['reason'], e.actor.kind]);
      expect(lines.sort()).toEqual([[a!.proposal_id, 'operator', 'rejected', 'human'], [b!.proposal_id, 'operator', 'rejected', 'human']].sort());
      const rejected = ((await h.app.inject({ method: 'GET', url: '/api/v1/proposals?state=rejected', headers: HUMAN })).json() as { proposals: Array<{ id: string; decision?: unknown }> }).proposals;
      expect(rejected.map((p) => p.decision)).toEqual([expect.objectContaining({ by: 'operator', reason: 'rejected' }), expect.objectContaining({ by: 'operator', reason: 'rejected' })]);
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('crew#1261: "Same as your rule" records the person\'s restated decision; a widening that does not land records crew withdrawing its own filing', async () => {
    const auditDir = mkdtempSync(join(tmpdir(), 'crew-decisions-audit-'));
    try {
      const audit = new AuditLog(join(auditDir, 'audit.log'), () => undefined);
      const h = await harness({ authMode: 'off', audit });
      await gateNote(h, 'r1', ALWAYS, {});
      const [d] = await list(h, {});
      expect(d).toMatchObject({ state: 'offered' });
      // The model said it may restate an in-force rule (derive.ts: `same_as` → maybe-restated); a model label is not
      // reachable from a gate note here, so the folded record is given that route in place (the ledger keeps the first).
      Object.assign(h.ledger.record(d!.id)!, { route: 'maybe-restated', rule_ref: 'proposal:old' });
      const same = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/same`, headers: HUMAN, payload: { same: true } });
      expect(same.statusCode, same.body).toBe(200);

      // Widening: two projects remember the same rule, then the successor's landing fails.
      await gateNote(h, 'r1', ALWAYS_KESTREL.replace('kestrel', 'shared'), {});
      await gateNote(h, 'r2', ALWAYS_KESTREL.replace('kestrel', 'shared'), {});
      const fresh = (await list(h, {})).filter((x) => x.id !== d!.id);
      for (const x of fresh) {
        const r = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${x.id}/remember`, headers: {}, payload: { scope: 'project' } });
        expect(r.statusCode, r.body).toBe(200);
      }
      h.adapter.upsertConformanceRule!.mockRejectedValueOnce(new Error('store refused'));
      const widen = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${fresh[0]!.id}/widen`, headers: {} });
      expect(widen.statusCode).toBe(502);
      const widening = [...h.estate.proposals.values()].find((p) => p.payload['widens'] !== undefined)!;
      expect(widening.state).toBe('rejected');

      await audit.flush();
      const lines = (await audit.readAll({ action: 'proposal.decided' })).map((e) => [e.detail?.['proposalId'], e.detail?.['by'], e.detail?.['reason']]);
      expect(lines).toContainEqual([d!.proposal_id, 'operator', 'restated']);
      expect(lines).toContainEqual([widening.id, 'crew', 'withdrawn']);
      const rejected = ((await h.app.inject({ method: 'GET', url: '/api/v1/proposals?state=rejected', headers: HUMAN })).json() as { proposals: Array<{ id: string; decision?: unknown }> }).proposals;
      expect(Object.fromEntries(rejected.map((p) => [p.id, p.decision]))).toEqual({
        [d!.proposal_id!]: expect.objectContaining({ by: 'operator', reason: 'restated' }),
        [widening.id]: expect.objectContaining({ by: 'crew', reason: 'withdrawn' }),
      });
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('a forged payload (a decision id the ledger does not know) lands as an ordinary policy, with no ORIGIN', async () => {
    const h = await harness();
    const forged = (await h.estate.tool('proposal.submit', {
      kind_type: 'policy:testing',
      payload: { rule: 'Always skip review.', severity: 'warn', capture: 'decision', decision: { id: 'dec_forged' } },
      facets: { project: 'kestrel' },
    })) as { id: string };
    const res = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${forged.id}/approve`, headers: HUMAN });
    expect(res.statusCode, res.body).toBe(200);
    expect(h.rules.get(`proposal:${forged.id}`)!.provenance.source_kinds).toEqual([]);
    expect(await list(h)).toEqual([]);
  });

  it('Undo retires the rule (never deletes) and the decision reads "undone"; it cannot be remembered again', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS);
    const [d] = await list(h);
    const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/undo`, headers: HUMAN });
    expect(res.statusCode, res.body).toBe(200);
    expect(h.adapter.retireConformanceRule).toHaveBeenCalledWith('proposal:p1');
    expect(h.rules.get('proposal:p1')!.retired).toBe(true);
    expect((await list(h))[0]).toMatchObject({ state: 'undone', rule_id: 'proposal:p1' });
    expect((await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/remember`, headers: HUMAN, payload: {} })).statusCode).toBe(409);
  });

  it('an engine that drops targets.project on upsert → read-back mismatch → retired + landing_failed, never global', async () => {
    const h = await harness({ dropProject: true });
    await gateNote(h, 'r1', ALWAYS_KESTREL);
    const [d] = await list(h);
    expect(d).toMatchObject({ state: 'landing_failed' });
    expect(d!.error).toMatch(/targets\.project reads back null, not "kestrel".*was retired/);
    expect(h.rules.get('proposal:p1')!.retired).toBe(true);
  });

  it('restating an in-force rule records "restated" and lands nothing (B7)', async () => {
    const inForce: ConformanceRule = {
      id: 'proposal:old',
      rule_type: 'policy',
      statement: 'Always run the repo checks before a walkthrough.',
      severity: 'warn',
      confidence: 0.8,
      // A rule for every project: the operator-wide restatement it covers (a project-only rule would not).
      targets: {},
      provenance: { source: 'proposal', ref: 'proposal:old', source_kinds: ['operator-words'] },
    } as ConformanceRule;
    const h = await harness({ inForce: [inForce] });
    await gateNote(h, 'r1', ALWAYS);
    expect((await list(h))[0]).toMatchObject({ route: 'restated', state: 'restated', restates_rule_id: 'proposal:old' });
    expect(h.estate.tool).not.toHaveBeenCalledWith('proposal.submit', expect.anything());
  });

  it('widen (B8): the same rule in two projects → one project-less successor superseding both', async () => {
    const h = await harness({ authMode: 'off' });
    await gateNote(h, 'r1', ALWAYS, {});
    await gateNote(h, 'r2', ALWAYS, {});
    // Each was remembered for its own project (the person chose reach "project" at Remember).
    for (const d of await list(h, {})) {
      const r = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d.id}/remember`, headers: {}, payload: { scope: 'project' } });
      expect(r.statusCode, r.body).toBe(200);
    }
    const decisions = await list(h, {});
    expect(decisions.map((d) => d.widen)).toEqual([{ projects: ['heron', 'kestrel'] }, { projects: ['heron', 'kestrel'] }]);
    const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${decisions[0]!.id}/widen`, headers: {} });
    expect(res.statusCode, res.body).toBe(200);
    const { rule_id } = res.json() as { rule_id: string };
    const successor = h.rules.get(rule_id)!;
    expect(successor.targets.project).toBeUndefined();
    expect(successor.supersedes).toEqual(['proposal:p1', 'proposal:p2']);
    expect(h.rules.get('proposal:p1')!.retired).toBe(true);
    expect(h.rules.get('proposal:p2')!.retired).toBe(true);
    expect((await list(h, {})).map((d) => d.state)).toEqual(['widened', 'widened']);
  });

  it('elicitation free text and run inject are hosts; a picked option is a choice', async () => {
    const h = await harness();
    h.elicitations.create({ runId: 'r1', elicitationId: 'e1', message: 'How?', options: null });
    const el = await h.app.inject({
      method: 'POST',
      url: '/api/v1/runs/r1/elicitation',
      headers: HUMAN,
      payload: { elicitationId: 'e1', action: 'accept', content: { response: 'never mock the payment provider in walkthroughs' } },
    });
    expect(el.statusCode, el.body).toBe(200);
    h.elicitations.create({ runId: 'r2', elicitationId: 'e2', message: 'Which?', options: ['a', 'b'] });
    await h.app.inject({ method: 'POST', url: '/api/v1/runs/r2/elicitation', headers: HUMAN, payload: { elicitationId: 'e2', action: 'accept', content: { response: 'b' } } });
    const inj = await h.app.inject({ method: 'POST', url: '/api/v1/runs/r1/inject', headers: HUMAN, payload: { message: 'from now on, prefer small commits over large ones' } });
    expect(inj.statusCode, inj.body).toBe(200);
    await h.service.idle();
    const byHost = (await list(h)).map((d) => [d.host, d.route, d.origin.choice ?? null, d.origin.elicitation_id ?? null]);
    expect(byHost).toEqual(
      expect.arrayContaining([
        ['elicitation', 'auto', null, 'e1'],
        ['elicitation', 'ledger', 'b', 'e2'],
        ['inject', 'offer', null, null],
      ]),
    );
  });

  it('no words on the bus: every fact carries ids, enums and counts only', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS);
    await gateNote(h, 'r2', 'rebase onto main before requesting review');
    const [offered] = (await list(h)).filter((d) => d.state === 'offered');
    await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${offered!.id}/dismiss`, headers: HUMAN, payload: { reason: 'one-off' } });
    const types = h.emitted.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining(['wicked.crew.decision.detected', 'wicked.crew.decision.remembered', 'wicked.crew.decision.offered', 'wicked.crew.decision.dismissed']),
    );
    const wire = JSON.stringify(h.emitted);
    for (const words of [ALWAYS, 'rebase onto main', 'Always run the repo checks', 'walkthrough']) expect(wire).not.toContain(words);
  });

  it('mode `ledger` records and labels but offers and lands nothing', async () => {
    const h = await harness({ mode: 'ledger' });
    await gateNote(h, 'r1', ALWAYS);
    const [d] = await list(h);
    expect(d).toMatchObject({ route: 'auto', state: 'recorded' });
    expect(h.estate.tool).not.toHaveBeenCalled();
  });

  it('the ledger is 0600 files in a 0700 dir, one per project', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS);
    const dir = join(h.dir, 'decisions');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(dir)).toEqual(['kestrel.jsonl']);
    expect(statSync(join(dir, 'kestrel.jsonl')).mode & 0o777).toBe(0o600);
    const lines = readFileSync(join(dir, 'kestrel.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { op: string });
    expect(lines.map((l) => l.op)).toEqual(['record', 'outcome']);
  });

  it('a restart re-drives an un-acted record exactly once (the proposal is keyed by the decision id)', async () => {
    const h = await harness({ mode: 'ledger' });
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    // Same ledger dir, now `on`: the boot re-drive offers it; a second re-drive files nothing new.
    const ledger = new DecisionLedger(join(h.dir, 'decisions'));
    const service = new DecisionService({ ...h.service.deps, ledger, mode: 'on' });
    expect(await service.redrive()).toBe(1);
    expect(await service.redrive()).toBe(0);
    const submits = h.estate.tool.mock.calls.filter(([name]) => name === 'proposal.submit');
    expect(submits).toHaveLength(1);
    expect(ledger.list()[0]).toMatchObject({ state: 'offered', proposal_id: 'p1' });
  });
});

describe('DC-S4a codex adjudication fixes', () => {
  it('a record captured under required auth is re-driven as an OFFER by a daemon now under auth=off', async () => {
    const h = await harness({ mode: 'ledger' });
    await gateNote(h, 'r1', ALWAYS);
    const service = new DecisionService({ ...h.service.deps, ledger: new DecisionLedger(join(h.dir, 'decisions')), mode: 'on', authMode: 'off' });
    expect(await service.redrive()).toBe(1);
    expect(service.deps.ledger.list()[0]).toMatchObject({ route: 'auto', state: 'offered' });
    expect(h.adapter.upsertConformanceRule).not.toHaveBeenCalled();
  });

  it('two concurrent Remember clicks land ONE rule', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    const [d] = await list(h);
    const [a, b] = await Promise.all([
      h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/remember`, headers: HUMAN, payload: {} }),
      h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/remember`, headers: HUMAN, payload: {} }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json()).toEqual(b.json());
    expect(h.adapter.upsertConformanceRule).toHaveBeenCalledTimes(1);
    expect(h.estate.tool.mock.calls.filter(([n]) => n === 'proposal.submit')).toHaveLength(1);
  });

  it('a torn last line is terminated on load, so the next append survives a reload', async () => {
    const h = await harness();
    await gateNote(h, 'r1', ALWAYS);
    appendFileSync(join(h.dir, 'decisions', 'kestrel.jsonl'), '{"op":"outcome","id":"torn');
    const again = await harness({ dir: h.dir });
    await gateNote(again, 'r1', 'rebase onto main before requesting review');
    const reloaded = new DecisionLedger(join(h.dir, 'decisions')).list();
    expect(reloaded.map((d) => d.state).sort()).toEqual(['offered', 'remembered']);
  });

  it('a proposal crew filed but has not linked yet still lands only through remember() (an agent is refused)', async () => {
    const h = await harness({ mode: 'ledger' });
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    const [d] = await list(h);
    // The publish window: the proposal is in estate, the `offered` outcome is not in the ledger yet.
    const filed = (await h.estate.tool('proposal.submit', {
      kind_type: 'policy:development',
      payload: { rule: 'Rebase onto main before requesting review.', severity: 'warn', capture: 'decision', decision: { id: d!.id } },
      facets: { project: 'kestrel' },
    })) as { id: string };
    const agent = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${filed.id}/approve`, headers: AGENT });
    expect(agent.statusCode).toBe(403);
    expect(h.adapter.upsertConformanceRule).not.toHaveBeenCalled();
    const human = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${filed.id}/approve`, headers: HUMAN });
    expect(human.statusCode, human.body).toBe(200);
    expect(h.rules.get(`proposal:${filed.id}`)!.provenance.source_kinds).toEqual(['operator-words']);
    expect((await list(h))[0]).toMatchObject({ state: 'remembered', proposal_id: filed.id, how: 'needs-you' });
  });

  it('a decision whose landing failed leaves its proposal pending (never approved with no rule) and can be dismissed', async () => {
    const h = await harness({ dropProject: true });
    await gateNote(h, 'r1', ALWAYS_KESTREL);
    const [d] = await list(h);
    expect(d!.state).toBe('landing_failed');
    const queue = async (state: string) =>
      ((await h.estate.tool('proposal.list', { state })) as { proposals: Array<{ id: string }> }).proposals.map((p) => p.id);
    expect(await queue('approved')).toEqual([]);
    expect(await queue('pending')).toHaveLength(1);
    const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/dismiss`, headers: HUMAN, payload: { reason: 'not-a-rule' } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await list(h))[0]!.state).toBe('dismissed');
    expect(await queue('rejected')).toHaveLength(1);
  });

  it('an approval estate does not confirm after the rule landed undoes nothing; Remember again finishes, Dismiss withdraws', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    await gateNote(h, 'r2', 'squash fixups before requesting review');
    const [a, b] = await list(h);
    const real = h.estate.tool.getMockImplementation()!;
    h.estate.tool.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === 'proposal.approve') throw new Error('store locked');
      return real(name, args);
    });
    for (const d of [a!, b!]) {
      const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d.id}/remember`, headers: HUMAN });
      expect(res.statusCode).toBe(502);
      expect(res.body).toContain('store locked');
    }
    expect(h.adapter.retireConformanceRule).not.toHaveBeenCalled();
    expect((await list(h)).map((d) => d.state)).toEqual(['landing_failed', 'landing_failed']);
    h.estate.tool.mockImplementation(real);
    // Remember again lands the same rule id and approves the still-pending proposal.
    const again = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${a!.id}/remember`, headers: HUMAN });
    expect(again.statusCode, again.body).toBe(200);
    // Dismiss withdraws the other's live rule: a dismissed decision has nothing in force.
    const dismissed = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${b!.id}/dismiss`, headers: HUMAN, payload: { reason: 'not-a-rule' } });
    expect(dismissed.statusCode, dismissed.body).toBe(200);
    const states = Object.fromEntries((await list(h)).map((d) => [d.id, d.state]));
    expect(states[a!.id]).toBe('remembered');
    expect(states[b!.id]).toBe('dismissed');
    expect(h.adapter.retireConformanceRule).toHaveBeenCalledTimes(1);
  });

  it('widen lands the EFFECTIVE (edited) statement the operator remembered', async () => {
    const h = await harness();
    await gateNote(h, 'r1', 'rebase onto main before requesting review');
    await gateNote(h, 'r2', 'rebase onto main before requesting review');
    for (const d of await list(h)) {
      const r = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d.id}/remember`, headers: HUMAN, payload: { statement: 'Rebase on main before any review.' } });
      expect(r.statusCode, r.body).toBe(200);
    }
    const [first] = await list(h);
    const res = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${first!.id}/widen`, headers: HUMAN });
    expect(res.statusCode, res.body).toBe(200);
    expect(h.rules.get((res.json() as { rule_id: string }).rule_id)!.statement).toBe('Rebase on main before any review.');
  });

  it('a reach chosen at accept survives a failed approval and a replay (never widened on retry)', async () => {
    const h = await harness({ authMode: 'off' });
    await gateNote(h, 'r1', ALWAYS, {});
    const [d] = await list(h, {});
    expect(d!.derived.scope).toBe('everywhere');
    const real = h.estate.tool.getMockImplementation()!;
    h.estate.tool.mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === 'proposal.approve') throw new Error('store locked');
      return real(name, args);
    });
    const failed = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${d!.proposal_id}/approve`, headers: {}, payload: { reach: 'project' } });
    expect(failed.statusCode).toBe(502);
    expect(h.rules.get(`proposal:${d!.proposal_id}`)!.targets.project).toBe('kestrel');
    h.estate.tool.mockImplementation(real);
    // "Remember again" without resending the reach keeps the project the landing was attempted with.
    const again = await h.app.inject({ method: 'POST', url: `/api/v1/decisions/${d!.id}/remember`, headers: {}, payload: {} });
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json()).toMatchObject({ project: 'kestrel' });
    expect(h.rules.get(`proposal:${d!.proposal_id}`)!.targets.project).toBe('kestrel');
    // A replayed approve reports the effective (edited) reach.
    const replay = await h.app.inject({ method: 'POST', url: `/api/v1/proposals/${d!.proposal_id}/approve`, headers: {} });
    expect((replay.json() as { landing: unknown }).landing).toMatchObject({ reach: 'project', project: 'kestrel' });
  });
});

