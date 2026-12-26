import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { GhExec, GitExec } from '../src/core/deliver.js';
import { registerRoutes, type RuntimeDeps } from '../src/api/routes.js';
import { AuditLog } from '../src/api/audit.js';
import { DeliveryIndex } from '../src/api/delivery-index.js';
import * as deliveryRecords from '../src/api/delivery-index.js';
import * as deliver from '../src/core/deliver.js';
import { RetryIndex } from '../src/api/retry-index.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { MembershipIndex } from '../src/projects/membership-index.js';
import type { CoreAdapter } from '../src/core/adapter.js';
import type { LaunchRunInput, SessionView } from '../src/core/types.js';
import { BUILTIN_WORKFLOWS } from './support/builtin-fixtures.js';

// The installed addon decides whether a run can start at a commit; the route's own decision is what is tested here.
const commitBase = vi.hoisted(() => ({ value: true }));
vi.mock('../src/core/adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/adapter.js')>()),
  addonSupportsCommitBase: () => commitBase.value,
}));

const HEAD = 'a'.repeat(40);
const BODY = { workflow: 'review-change', repoRef: 'repo', problem: 'review #12', power: false };
const AUTHOR = { key: 'claude', work_eligible: true, council_eligible: true };
const REVIEWER = { key: 'codex', work_eligible: true, council_eligible: true };
const apps: FastifyInstance[] = [];
// Whether an ordinary launch delivers follows the repository's origin, so the default repository is a throwaway one that
// has an origin. The checkout this suite runs from may have none.
let checkout: string;
beforeAll(() => {
  checkout = mkdtempSync(join(tmpdir(), 'crew-review-launch-'));
  execFileSync('git', ['init', '-q', checkout]);
  execFileSync('git', ['remote', 'add', 'origin', join(checkout, 'origin.git')], { cwd: checkout });
});
afterAll(() => { rmSync(checkout, { recursive: true, force: true }); });
// The PR read is pinned per the daemon's environment (crew#1792): these cases run as a daemon with none exported.
beforeEach(() => {
  vi.stubEnv('GH_TOKEN', '');
  vi.stubEnv('GH_ACCOUNT', '');
  commitBase.value = true;
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Reuse the revision route's fake adapter seam: inspect exactly what the engine would receive. */
function buildApp(opts: { roster?: unknown[]; views?: SessionView[]; ghFails?: boolean; deliverOutput?: string; root?: string; settings?: Record<string, unknown>; gh?: Mock<GhExec>; git?: Mock<GitExec> } = {}) {
  const launched: LaunchRunInput[] = [];
  const roster = opts.roster ?? [AUTHOR, REVIEWER];
  const views = opts.views ?? [{
    session: { id: 'A', repo_ref: 'repo', created_at: Date.now() / 1000 },
    units: [{ stage: 'build', role: 'creator', assigned_cli: 'claude' }],
  } as unknown as SessionView];
  const bug = BUILTIN_WORKFLOWS.find((w) => w.id === 'bug')!;
  const adapter = {
    sessionsDetail: vi.fn(async () => views),
    sessions: vi.fn(async () => views.map((v) => v.session.id)),
    runEvents: vi.fn(async () => null),
    runView: vi.fn(async (id: string) => views.find((v) => v.session.id === id) ?? null),
    listRepos: vi.fn(async () => [{ id: 'repo', name: 'repo', root_path: opts.root ?? checkout, registered_at: 1 }]),
    // A code-work default deliberately exercises the review's forced no-delivery decision.
    getWorkflow: vi.fn(() => bug),
    getSettings: vi.fn(async () => ({ deliverDefault: 'pr', ...opts.settings })),
    launchRun: vi.fn(async (input: LaunchRunInput) => { launched.push(input); return input.sessionId; }),
  } as unknown as CoreAdapter;
  const gh = opts.gh ?? vi.fn<GhExec>(async () => ({
    code: opts.ghFails ? 1 : 0, stderr: opts.ghFails ? 'lookup failed' : '',
    stdout: JSON.stringify({ headRefName: 'wicked/A', headRefOid: HEAD, url: 'https://github.com/org/repo/pull/12', state: 'OPEN', isCrossRepository: false }),
  }));
  const git = opts.git ?? vi.fn<GitExec>(async () => ({ code: 0, stdout: '', stderr: '' }));
  const deliveryIndex = new DeliveryIndex();
  const retryIndex = new RetryIndex();
  const audit = AuditLog.noop();
  const record = vi.spyOn(audit, 'record');
  const runtime: Partial<RuntimeDeps> = {
    deliveryIndex, retryIndex, reviewChange: { gh, git },
    rosterWithStanding: (() => roster) as NonNullable<RuntimeDeps['rosterWithStanding']>,
    signedIn: () => true,
    resolveLinkedIssues: async () => ({ issues: [], block: null }),
    worktreeExists: () => true, worktreeIsClean: async () => false, runBranchIsEmpty: async () => false,
    deliverExec: async () => ({ status: 0, output: opts.deliverOutput ?? '' }),
  };
  const app = Fastify({ logger: false });
  apps.push(app);
  registerRoutes(app, adapter, new GateCache(), new ElicitationCache(),
    { bus: null, index: new MembershipIndex(), log: () => undefined },
    { audit, authMode: 'off' }, runtime);
  const post = (extra: Record<string, unknown> = {}) => app.inject({ method: 'POST', url: '/api/v1/runs', payload: { ...BODY, ...extra } });
  return { app, post, launched, gh, git, record, deliveryIndex, retryIndex };
}

describe('review-change launch', () => {
  it('excludes the author from workers and judges and retains the review brief and audit', async () => {
    const { post, launched, gh, record } = buildApp();
    const res = await post();
    expect(res.statusCode, res.body).toBe(201);
    expect(launched).toHaveLength(1);
    expect(JSON.parse(launched[0]!.clisJson)).toEqual([REVIEWER]);
    expect(launched[0]!.excludeSeats).toEqual(['claude']);
    expect(launched[0]).not.toHaveProperty('deliver');
    expect(launched[0]!.baseRef).toBe('wicked/A');
    expect(launched[0]!.problem).toContain('Review target: PR #12');
    expect(launched[0]!.problem).toContain(`Head SHA: ${HEAD}`);
    expect(launched[0]!.problem).toContain('built by runs A (authors excluded: claude)');
    expect(launched[0]!.problem).toContain('Post nothing to the pull request.');
    expect(gh).toHaveBeenCalledWith(['pr', 'view', '12', '--json', 'headRefName,headRefOid,url,state,isCrossRepository'], { cwd: checkout, timeoutMs: 5000 });
    expect(record).toHaveBeenCalledWith('run.launched', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({
      deliver: 'none', reviewChange: { target: { kind: 'pr', number: 12 }, provenance: 'built_here', runs: ['A'], excluded: ['claude'], headSha: HEAD },
    }) }));
  });

  it('refuses an author-only roster with an explicit reduced-assurance retry', async () => {
    const { post, launched } = buildApp({ roster: [AUTHOR] });
    const res = await post();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'no_independent_reviewer', excluded: ['claude'], retryWith: { reducedAssurance: true } });
    expect(res.json().error).toContain('Sign in another seat');
    // crew#1884 (T-K4): a review says why it takes no stand-ins.
    expect(res.json().error).toContain('A review takes no stand-ins: its point is a reviewer who did none of the work');
    expect(launched).toHaveLength(0);
  });

  // The author is excluded before the roster is cut to one seat per CLI: the cut can drop the author's own record, and
  // with it the only word on which CLI the author runs.
  describe('an author under another name (`my-claude`, which runs claude)', () => {
    const CLAUDE = { ...AUTHOR, headless_invocation: 'claude -p "{PROMPT}"' };
    const ALIAS = { key: 'my-claude', headless_invocation: 'claude --model opus -p "{PROMPT}"', work_eligible: true, council_eligible: true };
    const CODEX = { ...REVIEWER, headless_invocation: 'codex exec "{PROMPT}"' };
    const views = [{
      session: { id: 'A', repo_ref: 'repo', created_at: Date.now() / 1000 },
      units: [{ stage: 'build', role: 'creator', assigned_cli: 'my-claude' }],
    } as unknown as SessionView];

    it('the base CLI neither reviews nor judges; a different CLI does', async () => {
      const { post, launched } = buildApp({ roster: [CLAUDE, ALIAS, CODEX], views });
      const res = await post();
      expect(res.statusCode, res.body).toBe(201);
      expect(JSON.parse(launched[0]!.clisJson).map((s: { key: string }) => s.key)).toEqual(['codex']);
      expect([...launched[0]!.excludeSeats!].sort()).toEqual(['claude', 'my-claude']);
      expect(res.json().leftOut).toBeUndefined();
    });

    it('with no other CLI it is the reduced-assurance choice, never a review by the same CLI', async () => {
      const { post, launched } = buildApp({ roster: [CLAUDE, ALIAS], views });
      const res = await post();
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: 'no_independent_reviewer', retryWith: { reducedAssurance: true } });
      expect(launched).toHaveLength(0);
    });

    it('a launch that sends its own seats without the author: the author is read from the installed roster', async () => {
      const { post, launched } = buildApp({ roster: [CLAUDE, ALIAS, CODEX], views });
      const res = await post({ clisJson: JSON.stringify([CLAUDE, CODEX]) });
      expect(res.statusCode, res.body).toBe(201);
      expect(JSON.parse(launched[0]!.clisJson).map((s: { key: string }) => s.key)).toEqual(['codex']);
    });

    it('an author whose seat was removed: Crew cannot tell what it ran, says so, and offers the reduced launch', async () => {
      const { post, launched } = buildApp({ roster: [CLAUDE, CODEX], views });
      const res = await post();
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: 'no_independent_reviewer', excluded: ['my-claude'], retryWith: { reducedAssurance: true } });
      expect(res.json().error).toContain('no longer has a record of my-claude');
      expect(launched).toHaveLength(0);
      expect((await post({ reducedAssurance: true })).statusCode).toBe(201);
    });

    it('two outside seats of one CLI are still one reviewer', async () => {
      const { post, launched } = buildApp({ roster: [CLAUDE, CODEX, { ...CODEX, key: 'codex#2' }] });
      const res = await post();
      expect(res.statusCode, res.body).toBe(201);
      expect(JSON.parse(launched[0]!.clisJson).map((s: { key: string }) => s.key)).toEqual(['codex']);
      expect(res.json().leftOut).toMatchObject([{ seat: 'codex#2', sharesWith: 'codex' }]);
    });
  });

  it('standIns on a review-change launch is 400 stand_ins_refused, saying why (crew#1884)', async () => {
    const { post, launched } = buildApp();
    const res = await post({ standIns: true });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: 'stand_ins_refused' });
    expect(res.json().error).toContain('A review takes no stand-ins');
    expect(launched).toHaveLength(0);
  });

  it('allows an explicit reduced-assurance author review and labels it', async () => {
    const { post, launched, record } = buildApp({ roster: [AUTHOR] });
    const res = await post({ reducedAssurance: true });
    expect(res.statusCode, res.body).toBe(201);
    expect(JSON.parse(launched[0]!.clisJson)).toEqual([AUTHOR]);
    expect(launched[0]).not.toHaveProperty('excludeSeats');
    expect(launched[0]!.reducedAssurance).toBe(true);
    expect(launched[0]!.problem).toContain("reduced assurance: the change's authors may review it");
    expect(launched[0]!.problem).not.toContain('authors excluded');
    expect(record).toHaveBeenCalledWith('run.launched', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({ reviewChange: expect.objectContaining({ excluded: [] }) }) }));
  });

  it.each([
    ['blank key', { ...REVIEWER, key: ' ' }],
    ['work standing', { ...REVIEWER, work_eligible: false }],
    ['work role', { ...REVIEWER, seat_eligible_for_work: false }],
    ['signed out', { ...REVIEWER, signed_in: false }],
    ['auth standing', { ...REVIEWER, auth: 'signed_out' }],
    ['engine bench', { key: 'codex', health: { usable: false } }],
  ])('refuses when the remaining seat cannot work: %s', async (_why, seat) => {
    const { post, launched } = buildApp({ roster: [AUTHOR, seat] });
    const res = await post();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('no_independent_reviewer');
    expect(launched).toHaveLength(0);
  });

  it.each([{ deliver: 'pr' }, { revisesPr: 12 }])('refuses review delivery or revision: %j', async (extra) => {
    const { post, launched } = buildApp();
    const res = await post(extra);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('a review posts nothing and never delivers');
    expect(launched).toHaveLength(0);
  });

  it('requires a repository', async () => {
    const { post, launched } = buildApp();
    const res = await post({ repoRef: undefined });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('review-change needs repoRef');
    expect(launched).toHaveLength(0);
  });

  it('refuses an unknown repository', async () => {
    const { post, launched } = buildApp();
    const res = await post({ repoRef: 'missing' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('repoRef names an unknown repo: missing');
    expect(launched).toHaveLength(0);
  });

  it('refuses unreadable authors even in reduced assurance', async () => {
    const { post, launched } = buildApp({ views: [] });
    for (const reducedAssurance of [false, true]) {
      const res = await post({ reducedAssurance });
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('review_authors_unknown');
    }
    expect(launched).toHaveLength(0);
  });

  it('refuses a malformed roster before handing it to the engine', async () => {
    const { post, launched } = buildApp();
    for (const clisJson of ['{', '{}']) {
      const res = await post({ clisJson });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('review-change needs clisJson to be a roster array');
    }
    expect(launched).toHaveLength(0);
  });

  it('refuses an author selected as primary after filtering the roster', async () => {
    const { post, launched } = buildApp();
    const res = await post({ primary: 'claude' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('not in this launch');
    expect(launched).toHaveLength(0);
  });

  it('uses the conservative provenance fallback when gh fails', async () => {
    const { post, launched, record } = buildApp({ ghFails: true });
    const res = await post();
    expect(res.statusCode, res.body).toBe(201);
    expect(launched[0]!.excludeSeats).toEqual(['claude']);
    expect(launched[0]!.problem).toContain('provenance unknown:');
    expect(record).toHaveBeenCalledWith('run.launched', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({ reviewChange: expect.objectContaining({ provenance: 'unknown' }) }) }));
  });

  it('reads a private PR as the repository\'s push identity, not gh\'s active account (crew#1792)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-1792-route-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/org/repo.git'], { cwd: root });
      // gh's active account cannot see the repository; only the pinned identity's own token can.
      const gh = vi.fn<GhExec>(async (args, o) => {
        if (args[0] === 'auth') return { code: args.includes('deliverbot') ? 0 : 1, stdout: args.includes('deliverbot') ? 'gho_deliverbot\n' : '', stderr: '' };
        return o.env?.['GH_TOKEN'] === 'gho_deliverbot'
          ? { code: 0, stderr: '', stdout: JSON.stringify({ headRefName: 'wicked/A', headRefOid: HEAD, url: 'https://github.com/org/repo/pull/12', state: 'OPEN', isCrossRepository: false }) }
          : { code: 1, stdout: '', stderr: "GraphQL: Could not resolve to a Repository with the name 'org/repo'. (repository)" };
      });
      const { post, launched, record } = buildApp({ root, gh, settings: { deliverIdentityByRepo: { repo: 'deliverbot' } } });
      const res = await post();
      expect(res.statusCode, res.body).toBe(201);
      expect(launched[0]!.problem).toContain('built by runs A (authors excluded: claude)');
      expect(record).toHaveBeenCalledWith('run.launched', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({ reviewChange: expect.objectContaining({ provenance: 'built_here' }) }) }));
      expect(gh).toHaveBeenCalledWith(['pr', 'view', '12', '--json', 'headRefName,headRefOid,url,state,isCrossRepository'],
        { cwd: root, timeoutMs: 5000, env: { GH_TOKEN: 'gho_deliverbot', GH_HOST: 'github.com', GH_REPO: 'github.com/org/repo' } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fetches a private branch target as the repository\'s push identity, not git\'s own credential helper (crew#1804)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-1804-route-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:org/private-app.git'], { cwd: root });
      const gh = vi.fn<GhExec>(async (args) => args[0] === 'auth' && args.includes('deliverbot')
        ? { code: 0, stdout: 'gho_deliverbot\n', stderr: '' } : { code: 1, stdout: '', stderr: 'no token' });
      // git's own helper holds another login that cannot see the repository: only the pinned token fetches.
      const git = vi.fn<GitExec>(async (args, _cwd, env) => {
        if (args.includes('fetch')) return env?.['GH_TOKEN'] === 'gho_deliverbot' && args.includes('https://github.com/org/private-app.git')
          ? { code: 0, stdout: '', stderr: '' } : { code: 128, stdout: '', stderr: "remote: Repository not found." };
        return { code: 0, stdout: args[0] === 'rev-parse' ? HEAD : '', stderr: '' };
      });
      const { post, launched, record } = buildApp({ root, gh, git, settings: { deliverIdentityByRepo: { repo: 'deliverbot' } } });
      const res = await post({ problem: 'review branch feature/min' });
      expect(res.statusCode, res.body).toBe(201);
      expect(launched[0]!.problem).toContain('built outside this studio');
      expect(record).toHaveBeenCalledWith('run.launched', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({ reviewChange: expect.objectContaining({ provenance: 'outside', headSha: HEAD }) }) }));
      const fetch = git.mock.calls.find(([args]) => args.includes('fetch'))!;
      expect(fetch[0].slice(-5)).toEqual(['fetch', '-q', '--no-recurse-submodules', 'https://github.com/org/private-app.git', '+refs/heads/feature/min:refs/remotes/origin/feature/min']);
      expect(fetch[0].join(' ')).not.toContain('gho_deliverbot');
      expect(fetch[2]).toMatchObject({ GH_TOKEN: 'gho_deliverbot', GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes a named review commit to the engine without enabling delivery', async () => {
    const { post, launched } = buildApp();
    const res = await post({ problem: `Review commit ${HEAD}` });
    expect(res.statusCode, res.body).toBe(201);
    expect(launched[0]).toMatchObject({
      workflow: 'review-change',
      baseRef: `commit:${HEAD}`,
    });
    expect(launched[0]).not.toHaveProperty('deliver');
    expect(launched[0]!.autoDeliver).not.toBe(true);
    expect(launched[0]!.revisesPr).toBeUndefined();
  });

  it('an engine that cannot start at a commit: the review of a named commit is refused before anything starts, saying what it needs', async () => {
    commitBase.value = false;
    const { post, launched, record } = buildApp();
    for (const extra of [{}, { reducedAssurance: true }]) {
      const res = await post({ problem: `Review commit ${HEAD}`, ...extra });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ code: 'engine_too_old', error: expect.stringMatching(/named commit.*Core\.supportsCommitBase.*Nothing was started/) });
    }
    expect(launched).toHaveLength(0);
    expect(record).not.toHaveBeenCalledWith('run.launched', expect.anything(), expect.anything());
  });

  it('an engine that cannot start at a commit still reviews a pull request, and words whose hash is no commit here', async () => {
    commitBase.value = false;
    const pr = buildApp();
    expect((await pr.post()).statusCode).toBe(201);
    expect(pr.launched[0]!.baseRef).toBe('wicked/A');
    const git = vi.fn<GitExec>(async (args) => ({ code: args[0] === 'cat-file' ? 1 : 0, stdout: '', stderr: '' }));
    const other = buildApp({ git, roster: [REVIEWER] });
    const res = await other.post({ problem: `Review the change behind ${HEAD}` });
    expect(res.statusCode, res.body).toBe(201);
    expect(other.launched[0]!.baseRef).toBeUndefined();
  });

  it('leaves an ordinary workflow launch unchanged', async () => {
    const { post, launched, gh, git, record } = buildApp();
    const res = await post({ workflow: 'bug' });
    expect(res.statusCode, res.body).toBe(201);
    expect(JSON.parse(launched[0]!.clisJson)).toEqual([AUTHOR, REVIEWER]);
    expect(launched[0]).not.toHaveProperty('excludeSeats');
    expect(launched[0]!.deliver).toBe('pr');
    expect(launched[0]!.problem).toBe(BODY.problem);
    expect(gh).not.toHaveBeenCalled();
    expect(git).not.toHaveBeenCalled();
    expect(record.mock.calls.find(([action]) => action === 'run.launched')?.[2]?.detail).not.toHaveProperty('reviewChange');
  });

  it.each([
    ['PR', 'https://github.com/org/repo/pull/12', 200],
    ['push-only', 'deliver: PUSHED-NO-PR wicked/A /srv/remote.git', 409],
  ])('records the post-hoc delivered commit for %s delivery', async (_kind, output, status) => {
    const readCommit = vi.spyOn(deliveryRecords, 'readDeliveredCommit').mockResolvedValue(HEAD);
    vi.spyOn(deliver, 'readDeliverOriginUrl').mockResolvedValue(null);
    const views = [{ session: { id: 'A', repo_ref: 'repo', status: 'completed', workdir: checkout, run_branch: 'feature/A', clis: [], workflow_id: 'bug' }, units: [] }] as unknown as SessionView[];
    const { app, record, deliveryIndex } = buildApp({ views, deliverOutput: output });
    const res = await app.inject({ method: 'POST', url: '/api/v1/runs/A/deliver' });
    expect(res.statusCode, res.body).toBe(status);
    expect(readCommit).toHaveBeenCalledWith(checkout, 'feature/A');
    expect(deliveryIndex.commitFor('A')).toBe(HEAD);
    expect(record).toHaveBeenCalledWith('run.delivered', expect.anything(), expect.objectContaining({ detail: expect.objectContaining({ commit: HEAD, via: 'post-hoc' }) }));
  });
});
