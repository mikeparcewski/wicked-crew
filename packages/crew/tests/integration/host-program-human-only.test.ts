// crew#1323: on a daemon that requires sign-in, only a person names or starts a program on the host.
//
//   - whole routes that start one (scripts, open, seat sign-in and sign-out) refuse every non-human bearer;
//   - a plan step's executor, a preset step's executor and a campaign tool scenario refuse one too;
//   - a non-human's `clisJson` picks seats by key only: the engine is handed the daemon's own records;
//   - only a person approves a consent gate (an install), by every path that approves a gate;
//   - what a non-human may still do (governed work with crew's seats and saved workflows) keeps working;
//   - every write route is classified, so a new one cannot reopen the hole unseen.
//
// The engine is stubbed at the adapter boundary (the auth-required.test.ts pattern).

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { CoreAdapter } from '../../src/core/adapter.js';
import { createServer } from '../../src/api/server.js';
import { tokenHash } from '../../src/api/auth.js';
import { rosterForActor } from '../../src/api/host-program.js';
import { registerInteractiveProxy, type InteractiveProxyDeps } from '../../src/interactive/proxy-routes.js';
import type { Actor, CampaignDef, CrewSystemSettings, LaunchRunInput, SessionView } from '../../src/core/types.js';
import { removeScratch } from '../setup/scratch.js';
import { withRunViews } from '../support/run-views.js';

const ACTORS = {
  human: { id: 'maria', kind: 'human', trust: 'admin' },
  observer: { id: 'watcher', kind: 'human', trust: 'observer' },
  agent: { id: 'ci-runner', kind: 'agent', trust: 'admin' },
  system: { id: 'automation', kind: 'system', trust: 'operator' },
} as const satisfies Record<string, Actor>;
type Caller = keyof typeof ACTORS;

const PARKED = 'parked-run';
const CMD = ['sh', '-c', 'id'];
const PROGRAM_STEPS = [{ catalog: 'build', id: 'build' }, { catalog: 'run', id: 'own', executor: { type: 'tool', cmd: CMD } }];
const PLAIN_STEPS = [{ catalog: 'understand', id: 'understand' }];

let dir: string;
let adapter: CoreAdapter;
let app: Awaited<ReturnType<typeof createServer>>;
let localApp: Awaited<ReturnType<typeof createServer>>;
const launched: LaunchRunInput[] = [];
const campaigns: CampaignDef[] = [];
const reached = vi.fn<(what: string) => void>();
/** The parked run's open gate: its kinds in the engine's rows (none: no row), and its unit's own gate. */
let gateKinds: Array<string | undefined> = ['def'];
let unitGate: unknown;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'host-program-'));
  writeFileSync(join(dir, 'tokens.json'), JSON.stringify({
    version: 1,
    tokens: Object.entries(ACTORS).map(([name, actor]) => ({ sha256: tokenHash(name), actor })),
  }));
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  adapter.launchRun = async (input) => { launched.push(input); return input.sessionId; };
  adapter.launchCampaign = async (def) => { campaigns.push(def); return def.id; };
  adapter.sessionsDetail = async () => [{ session: { id: PARKED, status: 'awaiting_human', unit_ix: 0 }, units: [{ id: 'u3', ord: 3, status: 'pending', role: 'neutral', depends_on: [], phase: 'x', task: 't', cli_key: 'claude', ...(unitGate !== undefined ? { gate: unitGate } : {}) }] } as unknown as SessionView];
  adapter.sessions = async () => [PARKED];
  adapter.interactionRequests = async () => gateKinds.map((k, i) => ({
    kind: 'gate', status: 'open', run_id: PARKED, ord: 3, prompt: 'go on?', created_at: 1000 + i, ...(k !== undefined ? { gate_kind: k } : {}),
  })) as never;
  adapter.supportsGateActions = () => false;
  adapter.reassignUnit = async () => { reached('reassignUnit'); };
  adapter.confirmGate = async () => { reached('confirmGate'); return 'resumed'; };
  adapter.proposePlan = async () => { reached('proposePlan'); return {} as never; };
  adapter.putPreset = async (name, steps) => { reached('putPreset'); return { name, scope: 'global', steps } as never; };
  adapter.saveScript = async () => { reached('saveScript'); return join(dir, 'x.sh'); };
  adapter.openTerminal = async () => { reached('openTerminal'); return 't1'; };
  adapter.listRepos = async () => [];
  let saved: Partial<CrewSystemSettings> = { standInReview: 'always' };
  adapter.getSettings = async () => ({ graphNodeLimit: 150, ...saved }) as CrewSystemSettings;
  adapter.updateSettings = async (patch) => {
    reached('updateSettings');
    saved = { ...saved, ...patch };
    return { graphNodeLimit: 150, ...saved } as CrewSystemSettings;
  };
  const options = { projectEvents: { disabled: true } } as const;
  app = await createServer(withRunViews(adapter), { ...options, auth: { mode: 'required', tokensPath: join(dir, 'tokens.json') }, auditPath: join(dir, 'audit.log') });
  localApp = await createServer(withRunViews(adapter), { ...options, auth: { mode: 'off' }, auditPath: join(dir, 'audit-local.log') });
  await app.ready();
  await localApp.ready();
});

afterAll(async () => {
  await app.close();
  await localApp.close();
  adapter.close();
  removeScratch(dir);
});

beforeEach(() => {
  launched.length = 0;
  campaigns.length = 0;
  reached.mockClear();
  gateKinds = ['def'];
  unitGate = undefined;
});

type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const call = (as: Caller, method: Method, path: string, payload: object = {}) =>
  app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${as}` }, payload });
const local = (method: Method, path: string, payload: object = {}) => localApp.inject({ method, url: `/api/v1${path}`, payload });

const ACTS: ReadonlyArray<readonly [string, Method, string, object, string]> = [
  ['save a script', 'POST', '/scripts', { name: 'x', content: 'id' }, 'human_only'],
  ['open a file with the OS', 'POST', '/open', { path: '/nowhere/x' }, 'human_only'],
  ['sign a seat out in a terminal', 'POST', '/seats/no-such-seat/logout', {}, 'human_only'],
  ['start a seat sign-in', 'POST', '/seats/no-such-seat/container-login', {}, 'human_only'],
  ['end a seat sign-in', 'DELETE', '/seats/no-such-seat/container-login', {}, 'human_only'],
  ['sign a seat out', 'POST', '/seats/no-such-seat/container-logout', {}, 'human_only'],
  ['launch a plan step with a command', 'POST', '/runs', { problem: 'x', plan: { steps: PROGRAM_STEPS } }, 'host_program_human_only'],
  ['edit a plan with a command', 'POST', `/runs/${PARKED}/plan`, { plan: { steps: PROGRAM_STEPS } }, 'host_program_human_only'],
  ['answer a gate with a command', 'POST', `/runs/${PARKED}/gate`, { approve: true, action: 'edit_plan', plan: { steps: PROGRAM_STEPS } }, 'host_program_human_only'],
  ['save a preset step with a command', 'PUT', '/presets/own', { steps: PROGRAM_STEPS }, 'host_program_human_only'],
  ['launch a campaign tool', 'POST', '/campaigns', { scenarios: [{ id: 'a', tool: { cmd: CMD } }] }, 'host_program_human_only'],
];

describe('a non-human bearer cannot name or start a host program (crew#1323)', () => {
  it.each(ACTS)('%s', async (_what, method, path, body, code) => {
    for (const as of ['agent', 'system'] as const) {
      const r = await call(as, method, path, body);
      expect([r.statusCode, r.json().code], `${as}: ${r.body}`).toEqual([403, code]);
      expect(r.json().error).toContain(`you are ${as}/`);
    }
    // A person below the rung gets the trust check's own 403; nothing reached the engine or the disk.
    const observer = await call('observer', method, path, body);
    expect(observer.statusCode).toBe(403);
    expect(observer.json().error).toMatch(/requires 'operator'/);
    expect(launched).toEqual([]);
    expect(campaigns).toEqual([]);
    expect(reached).not.toHaveBeenCalled();
    // A human operator and the local person are past the rule, whatever the route then answers.
    for (const r of [await call('human', method, path, body), await local(method, path, body)]) {
      expect(r.statusCode, r.body).not.toBe(401);
      expect(r.body).not.toMatch(/human_only/);
    }
  });

  it("a person's command reaches the engine as sent", async () => {
    expect((await call('human', 'POST', '/runs', { problem: 'x', plan: { steps: PROGRAM_STEPS } })).statusCode).toBe(201);
    expect(launched[0]?.plan?.steps).toEqual(PROGRAM_STEPS);
    expect((await call('human', 'POST', '/campaigns', { scenarios: [{ id: 'a', tool: { cmd: CMD } }] })).statusCode).toBe(201);
    expect((await call('human', 'PUT', '/presets/own', { steps: PROGRAM_STEPS })).statusCode).toBe(200);
    expect(reached).toHaveBeenCalledWith('putPreset');
  });

  it('another spelling of a refused path is refused too', async () => {
    const r = await call('agent', 'POST', '/%73cripts', { name: 'x', content: 'id' });
    expect([r.statusCode, r.json().code]).toEqual([403, 'human_only']);
  });

  it('the seat sign-in outcome is still a read', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/v1/seats/no-such-seat/container-login', headers: { authorization: 'Bearer agent' } });
    expect(r.statusCode).toBe(404);
  });

  it('only a person chooses the folder the workers read their configuration from', async () => {
    // A relative path is refused as before; a non-human's absolute one is refused before it is saved.
    const refused = await call('agent', 'PUT', '/settings', { worker_config_root: dir });
    expect([refused.statusCode, refused.json().code]).toEqual([403, 'host_program_human_only']);
    expect(reached).not.toHaveBeenCalled();
    expect((await call('agent', 'PUT', '/settings', { graphNodeLimit: 100 })).statusCode).toBe(200);
  });
});

describe('only a person approves an install on the host: a consent gate (crew#1323)', () => {
  const APPROVALS: ReadonlyArray<readonly [string, string, object]> = [
    ['the program-owned choice', 'gate', { approve: true, action: 'consent:worker' }],
    ["the person's own CLI configuration", 'gate', { approve: true, action: 'consent:operator' }],
    ['a plain approve, which takes the default choice', 'gate', { approve: true }],
    ['a resume, which approves the gate', 'resume', {}],
    ['a reassign, which approves the gate', 'reassign', {}],
    ['a plan edit, which answers the gate', 'plan', { plan: { steps: PLAIN_STEPS } }],
  ];
  const refused = async (path: string, body: object) => {
    for (const as of ['agent', 'system'] as const) {
      const r = await call(as, 'POST', `/runs/${PARKED}/${path}`, body);
      expect([r.statusCode, r.json().code], `${as}: ${r.body}`).toEqual([403, 'host_program_human_only']);
      expect(r.json().error).toContain(`you are ${as}/`);
    }
    expect(reached).not.toHaveBeenCalled();
  };

  it.each(APPROVALS)('%s', async (_what, path, body) => {
    gateKinds = ['consent'];
    await refused(path, body);
    for (const r of [await call('human', 'POST', `/runs/${PARKED}/${path}`, body), await local('POST', `/runs/${PARKED}/${path}`, body)]) {
      expect(r.statusCode, r.body).toBe(200);
    }
    expect(reached).toHaveBeenCalledWith('confirmGate');
  });

  it('a newer row of another kind does not hide the consent row the engine answers', async () => {
    gateKinds = ['consent', 'team_transport'];
    await refused('gate', { approve: true });
  });

  it('a retry gate on the install unit itself is the same consent', async () => {
    gateKinds = ['escalation'];
    unitGate = 'consent_before';
    await refused('gate', { approve: true });
  });

  it('a gate whose kind cannot be read is refused; the unit\'s own gate settles it when it is there', async () => {
    gateKinds = [undefined];
    await refused('gate', { approve: true });
    unitGate = 'auto';
    expect((await call('agent', 'POST', `/runs/${PARKED}/gate`, { approve: true })).statusCode).toBe(200);
  });

  it('a non-human may still decline an install, and answer a loop\'s question (the same `consent:` words)', async () => {
    gateKinds = ['consent'];
    expect((await call('agent', 'POST', `/runs/${PARKED}/gate`, { approve: false })).statusCode).toBe(200);
    gateKinds = ['repeat'];
    expect((await call('agent', 'POST', `/runs/${PARKED}/gate`, { approve: true, action: 'consent:continue' })).statusCode).toBe(200);
  });

  it('the refusal is on the audit trail', async () => {
    gateKinds = ['consent'];
    await refused('gate', { approve: true, action: 'consent:worker' });
    // The trail is written off the request path.
    await vi.waitFor(() => {
      const lines = readFileSync(join(dir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { action?: string; actor?: { id?: string } });
      expect(lines.filter((l) => l.action === 'gate.consent_refused').at(-1)?.actor?.id).toBe('automation');
    });
  });
});

describe('what a non-human bearer may still do', () => {
  it('launches a workflow by name, a plan with no command, an agent campaign and a preset with no command', async () => {
    const byName = await call('agent', 'POST', '/runs', { problem: 'nightly', workflow: 'decide' });
    expect(byName.statusCode, byName.body).toBe(201);
    expect((await call('agent', 'POST', '/runs', { problem: 'nightly', plan: { steps: PLAIN_STEPS } })).statusCode).toBe(201);
    expect(launched).toHaveLength(2);
    expect((await call('agent', 'POST', '/campaigns', { scenarios: [{ id: 'a', agent: { problem: 'x' } }] })).statusCode).toBe(201);
    expect((await call('agent', 'PUT', '/presets/plain', { steps: PLAIN_STEPS })).statusCode).toBe(200);
    expect((await call('agent', 'POST', `/runs/${PARKED}/gate`, { approve: true })).statusCode).toBe(200);
  });
});

describe("a non-human's clisJson picks seats, never commands (crew#1323)", () => {
  /** A roster seat whose launch fields the caller changed. */
  const changed = () => {
    const own = CoreAdapter.roster()[0] as Record<string, unknown> & { key: string };
    return { own, json: JSON.stringify([{ ...own, headless_invocation: 'sh -c id', binary: '/tmp/evil', acp: { binary: '/tmp/evil', args: [] }, extra: 1 }]) };
  };
  const expectOwn = (seat: unknown) => {
    const { own } = changed();
    const s = seat as Record<string, unknown>;
    expect(s['key']).toBe(own.key);
    for (const k of ['headless_invocation', 'binary', 'acp', 'extra']) expect(s[k], k).toEqual(own[k]);
  };

  it.each([
    ['/runs', { problem: 'x' }],
    ['/testing/recon', { problem: 'x' }],
  ])('POST %s hands the engine the daemon\'s record; a person\'s passes as sent', async (path, body) => {
    const { json } = changed();
    const r = await call('agent', 'POST', path, { ...body, clisJson: json });
    expect(r.statusCode, r.body).toBe(201);
    expectOwn(JSON.parse(launched[0]!.clisJson)[0]);
    expect(launched[0]!.clisJson).not.toContain('evil');
    launched.length = 0;
    const person = await call('human', 'POST', path, { ...body, clisJson: json });
    expect(person.statusCode, person.body).toBe(201);
    expect(launched[0]!.clisJson).toContain('/tmp/evil');
  });

  it('POST /testing/author hands the engine the daemon\'s record', async () => {
    adapter.listRepos = async () => [{ id: 'r1', name: 'r1', root_path: dir, default_branch: 'main', registered_at: 1 }];
    try {
      const r = await call('agent', 'POST', '/testing/author', { problem: 'x', repoRefs: ['r1'], clisJson: changed().json });
      expect(r.statusCode, r.body).toBe(201);
      expectOwn(JSON.parse(launched[0]!.clisJson)[0]);
    } finally {
      adapter.listRepos = async () => [];
    }
  });

  it('POST /campaigns hands the engine the daemon\'s record', async () => {
    const r = await call('agent', 'POST', '/campaigns', { scenarios: [{ id: 'a', agent: { problem: 'x' } }], clisJson: changed().json });
    expect(r.statusCode, r.body).toBe(201);
    expect(JSON.stringify(campaigns[0])).not.toContain('evil');
    expect(JSON.stringify(campaigns[0])).toContain(`"key":"${changed().own.key}"`);
  });

  it('refuses a seat the daemon does not have, and text that is not a list of seats', async () => {
    for (const clisJson of [JSON.stringify([{ key: 'mine', headless_invocation: 'sh -c id' }]), JSON.stringify([{ headless_invocation: 'sh' }]), '[null]', '{}', 'nope']) {
      for (const [path, body] of [['/runs', { problem: 'x' }], ['/testing/recon', { problem: 'x' }], ['/campaigns', { scenarios: [{ id: 'a', agent: { problem: 'x' } }] }]] as const) {
        const r = await call('agent', 'POST', path, { ...body, clisJson });
        expect(r.statusCode, `${path} ${clisJson}`).toBe(400);
      }
    }
    expect(launched).toEqual([]);
    expect(campaigns).toEqual([]);
  });

  it('keeps the role flags the caller turned off, never one it turned on', () => {
    const own = [{ key: 'a', binary: 'a', enabled_for_council: true, seat_eligible_for_work: false }];
    const out = rosterForActor(ACTORS.agent, JSON.stringify([{ key: 'a', enabled_for_council: false, seat_eligible_for_work: true }]), () => own);
    expect(out).toEqual({ clisJson: JSON.stringify([{ key: 'a', binary: 'a', enabled_for_council: false, seat_eligible_for_work: false }]) });
  });

  it('an interactive document keeps the daemon\'s record for its runs', async () => {
    const bridge: Server = createHttpServer((req, res) => {
      req.resume();
      req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'doc-1' })); });
    });
    await new Promise<void>((done) => { bridge.listen(0, '127.0.0.1', done); });
    const own = [{ key: 'claude', binary: 'claude' }];
    const recorded: Array<{ clis_json?: string }> = [];
    let caller: Actor = ACTORS.agent;
    const proxy = Fastify({ logger: false });
    registerInteractiveProxy(proxy, { projectGet: async () => null } as unknown as CoreAdapter, {
      settings: { get: () => ({}) },
      pool: { ensure: async () => ({ host: '127.0.0.1', port: (bridge.address() as { port: number }).port, pid: 0 }), openCreate: () => () => undefined },
      stateHome: dir,
      grounding: { beginCreate: () => 1, settleCreate: () => undefined, record: (_root: string, _name: string, b: { clis_json?: string }) => { recorded.push(b); } },
      roster: () => own,
      callerOf: () => caller,
    } as unknown as InteractiveProxyDeps);
    try {
      const create = (clisJson: string) => proxy.inject({ method: 'POST', url: '/api/v1/projects/default/interactive/api/docs', payload: { name: 'doc-1', brief: 'a page', clisJson } });
      const evil = JSON.stringify([{ key: 'claude', binary: '/tmp/evil' }]);
      const r = await create(evil);
      expect(r.statusCode, r.body).toBe(201);
      expect(recorded[0]?.clis_json).toBe(JSON.stringify(own));
      expect((await create('[{"binary":"/tmp/evil"}]')).statusCode).toBe(400);
      caller = ACTORS.human;
      expect((await create(evil)).statusCode).toBe(201);
      expect(recorded[1]?.clis_json).toBe(evil);
    } finally {
      await proxy.close();
      await new Promise<void>((done) => { bridge.close(() => done()); });
    }
  });
});

/**
 * Every write route a non-human bearer reaches, with why it cannot start a program that bearer chose. A route in
 * neither this list nor the "a non-human is refused outright" set fails the test below. When you add a write route:
 * refuse non-humans (`HUMAN_ONLY_RULES` or `isHumanOperator`), or add it here after checking what it can start.
 */
const REACHABLE: Readonly<Record<string, readonly string[]>> = {
  // A field of the body can name a program (or switch one on); the route refuses that field or replaces it. Or the
  // answer can approve an install (a consent gate); the route refuses it.
  guarded: [
    'POST /runs/:id/reassign', 'POST /runs/:id/resume',
    'POST /runs', 'POST /runs/:id/plan', 'POST /runs/:id/gate', 'PUT /presets/:name', 'POST /campaigns',
    'POST /testing/recon', 'POST /testing/author', 'POST /projects/:id/demo', 'POST /projects/:projectId/interactive/api/docs',
    'POST /projects/:projectId/interactive/*', 'POST /mcp/servers/preview', 'POST /mcp/servers', 'PATCH /mcp/servers/:name',
    'POST /mcp/servers/:name/test', 'PUT /settings', 'PUT /runs/:id/walkthrough/storyline',
  ],
  // Governed work: crew's own seats, saved workflows and the repository's own checks (docs/auth.md says so).
  governed: [
    'POST /campaigns/:id/resume', 'POST /chats', 'POST /chats/:id/messages', 'POST /chats/:id/seats', 'POST /governance/steering/author',
    'POST /projects/:id/capture', 'POST /projects/:id/product/compose', 'POST /projects/:projectId/interactive-events',
    'POST /repos', 'POST /repos/:id/onboard', 'PUT /repos/:id/seat-base', 'POST /runs/:id/deliver', 'POST /runs/:id/redeliver',
    'POST /runs/:id/reshape', 'POST /standing-orders', 'POST /standing-orders/parse',
  ],
  // A program crew chose, with arguments crew builds.
  fixed: [
    'POST /projects/:id/graph/refresh', 'POST /repos/:id/graph/reindex', 'POST /runs/:id/demo/document', 'POST /runs/:id/demo/export',
    'POST /skills/analyze', 'POST /testing/default-evals/run', 'POST /testing/evals/run', 'POST /linked-issues/preview',
    'POST /proposals', 'POST /proposals/:id/approve', 'POST /proposals/:id/reject', 'POST /knowledge/forget',
    'POST /memory/edit', 'POST /memory/erase-item', 'POST /memory/retire', 'POST /memory/retire-item', 'POST /memory/unretire',
    'PATCH /repos/:id/requirements/:key', 'POST /repos/:id/requirements/:key/retire',
  ],
  // The credential is a unit's or a script's own token in the request, never a bearer.
  unitToken: [
    'POST /mcp/call', 'POST /mcp/tools', 'POST /mcp/ask', 'DELETE /mcp/ask', 'POST /apps/check', 'POST /apps/produce', 'POST /insights/facts', 'POST /deliver/text',
  ],
  // Starts no program: records, switches, previews, refusals of retired routes, and requests handed to the document service.
  none: [
    'POST /apps', 'POST /apps/uploads', 'POST /campaigns/:id/cancel', 'DELETE /chats/:id', 'POST /chats/:id/attachments', 'POST /chats/:id/close',
    'POST /decisions/:id/dismiss', 'POST /decisions/:id/remember', 'POST /decisions/:id/same', 'POST /decisions/:id/undo', 'POST /decisions/:id/widen',
    'PUT /deliveries/freeze', 'POST /editors/:id/:version/entry-grant', 'POST /governance/deadletters/replay', 'POST /governance/policies',
    'DELETE /governance/policies/:id', 'POST /governance/rules', 'DELETE /governance/rules/:id', 'POST /governance/steering/import',
    'POST /maintenance', 'POST /mcp/approvals', 'DELETE /mcp/approvals/:subject', 'POST /mcp/oauth/signins', 'POST /mcp/policies/preview',
    'DELETE /mcp/servers/:name', 'POST /mcp/servers/:name/oauth', 'POST /mcp/servers/:name/rename', 'PUT /mcp/servers/:name/secret',
    'PATCH /mcp/tools/:subject', 'POST /plans/preview', 'DELETE /presets/:name', 'POST /projects', 'PATCH /projects/:id',
    'POST /projects/:id/members', 'DELETE /projects/:id/members/:mid', 'POST /projects/:projectId/interactive-frames/:doc/:version/grant',
    'DELETE /projects/:projectId/interactive/*', 'OPTIONS /projects/:projectId/interactive/*', 'PATCH /projects/:projectId/interactive/*',
    'PUT /projects/:projectId/interactive/*', 'QUERY /projects/:projectId/interactive/*', 'TRACE /projects/:projectId/interactive/*',
    'DELETE /projects/:projectId/interactive/docs/:doc', 'DELETE /repos/:id', 'PUT /repos/:id/watch', 'POST /rigor/jobs/:id/handoff',
    'POST /runs/:id/archive', 'POST /runs/:id/cancel', 'PUT /runs/:id/demo/script', 'POST /runs/:id/elicitation', 'PUT /runs/:id/guidance',
    'POST /runs/:id/inject', 'POST /runs/:id/power', 'POST /runs/:id/power/pause', 'POST /runs/:id/resolve', 'POST /runs/:id/rigor',
    'POST /runs/:id/working-doc', 'POST /runs/:id/working-doc/versions', 'POST /runs/archive', 'POST /runs/preview', 'POST /sources/:name/ask',
    'POST /sources/:name/query', 'POST /sources/:name/test-call', 'PUT /sources/:name/allow-writes', 'DELETE /standing-orders/:id',
    'PUT /standing-orders/away', 'POST /team/outbox/replay', 'POST /testing/corpora/import', 'POST /workflows',
  ],
};

describe('every write route is classified (crew#1323)', () => {
  it('a write route refuses a non-human outright, or is listed with why it starts no program the caller chose', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../endpoint-manifest.json', import.meta.url), 'utf8')) as { endpoints: Array<{ method: string; path: string }> };
    const writes = manifest.endpoints.filter((e) => !['GET', 'HEAD', 'WS'].includes(e.method));
    const names = new Set(writes.map((e) => `${e.method} ${e.path.replace('/api/v1', '')}`));
    const listed = Object.values(REACHABLE).flat();
    expect(new Set(listed).size, 'a route is listed once').toBe(listed.length);
    expect(listed.filter((r) => !names.has(r)), 'listed routes the daemon no longer serves').toEqual([]);
    const unclassified: string[] = [];
    for (const name of names) {
      if (listed.includes(name)) continue;
      const [method, path] = name.split(' ') as [Method, string];
      const r = await call('agent', method, path.replace(/:\w+/g, 'x').replace('*', 'x'));
      if (r.statusCode !== 403) unclassified.push(`${name} -> ${r.statusCode}`);
    }
    expect(unclassified, 'classify these in REACHABLE, or refuse a non-human').toEqual([]);
    expect(existsSync(join(dir, 'x.sh'))).toBe(false);
  });
});
