// crew#2011 C1 (DES-2011 §3.1, §3.2): the deliver adapter seam. A repository resolves its code half from its origin:
// the built-in host table first, then the hosts the operator declared (`forgeHosts`). A declared host routes to its
// adapter: the credential preflight asks about THAT host, the card names it, and the script opens the pull request
// there pinned to the consented repository (GH_REPO), refuses a drifted origin before staging, and never reads gh's "not a known GitHub host"
// as push-only. An undeclared host keeps today's behaviour exactly (gh is tried; its refusal is push-only).
//
// The script runs as core runs it (`bash -lc <script>`) in a run worktree. The declared host is an ssh remote
// (`git@ghe.example.test:o/r.git`) whose transport is a stub ssh that serves a local bare repository, and gh is a stub
// on a PATH we control (HOME's .bash_profile prepends it).

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DELIVER_PUSHED_NO_PR_MARKER, deliverGateInstructions, deliverPrScript, deliverTargetView, resolvePullRequest, type DeliverScriptOptions, type GhExec } from '../src/core/deliver.js';
import { credentialsMissingIn, deliverCredentialsProbe, missingCredentialsIn } from '../src/core/deliver-credentials.js';
import { codeHalfOf, declarableKinds, forgeHostsFrom, PROVIDERS, type ForgeHost } from '../src/core/providers.js';
import { deliverAdapterFor } from '../src/core/deliver-adapters.js';
import { trustedOutcomeIn } from '../src/core/deliver-triage.js';
import { registerRoutes } from '../src/api/routes.js';
import { GateCache } from '../src/api/gate-cache.js';
import { ElicitationCache } from '../src/api/elicitation-cache.js';
import { CoreAdapter, settingsFilePath } from '../src/core/adapter.js';
import type { SystemSettings } from '../src/core/types.js';

const RUN_ID = '2011c1de-0000-4000-8000-00000000c0de';
const NONCE = '0123456789abcdef0123456789abcdef';
const GHES = 'ghe.example.test';
const ORIGIN = `git@${GHES}:o/r.git`;
const DECLARED: ForgeHost[] = [{ host: GHES, kind: 'github' }];

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('crew#2011 C1 provider table and code-half resolution (pure)', () => {
  it('the built-in host table answers first; a host it does not name has no code half unless declared', () => {
    expect(codeHalfOf('https://github.com/o/r.git')).toEqual({ adapter: 'github', provider: 'github', host: 'github.com', declared: false });
    expect(codeHalfOf('git@ssh.github.com:o/r.git')?.adapter).toBe('github');
    expect(codeHalfOf('https://dev.azure.com/org/proj/_git/repo')?.adapter).toBe('ado');
    expect(codeHalfOf('https://org.visualstudio.com/proj/_git/repo')?.adapter).toBe('ado');
    // Bitbucket has no code half until its adapter lands (C3): push-only, as before. GitLab's landed with C2.
    expect(codeHalfOf('https://gitlab.com/g/sub/p.git')?.adapter).toBe('gitlab');
    expect(codeHalfOf('https://bitbucket.org/w/r.git')).toBeNull();
    expect(codeHalfOf('/srv/git/r.git')).toBeNull();
    expect(codeHalfOf(null)).toBeNull();
    expect(codeHalfOf(ORIGIN)).toBeNull();
    expect(codeHalfOf(ORIGIN, DECLARED)).toEqual({ adapter: 'github', provider: 'github', host: GHES, declared: true });
    expect(codeHalfOf(`https://${GHES}/o/r.git`, DECLARED)?.declared).toBe(true);
    // A declared host never stands in for another one.
    expect(codeHalfOf('git@ghe2.example.test:o/r.git', DECLARED)).toBeNull();
  });

  it('declares both halves of each provider in one frozen table', () => {
    expect(Object.isFrozen(PROVIDERS)).toBe(true);
    expect(Object.isFrozen(PROVIDERS[0])).toBe(true);
    const by = Object.fromEntries(PROVIDERS.map((p) => [p.id, { code: p.code, pm: p.pm }]));
    expect(by['github']).toEqual({ code: 'github', pm: 'github' });
    expect(by['ado']).toEqual({ code: 'ado', pm: 'ado' });
    expect(by['gitlab']).toEqual({ code: 'gitlab', pm: 'gitlab' });
    expect(by['jira']).toEqual({ code: null, pm: 'jira' });
    expect(declarableKinds()).toEqual(['github', 'gitlab']);
  });

  it('forgeHosts: one validator; hosts are lowercased; a built-in host, a duplicate, a kind with no adapter and a URL are refused', () => {
    expect(forgeHostsFrom([{ host: ' GHE.Example.Test ', kind: 'github' }])).toEqual({ ok: true, value: [{ host: GHES, kind: 'github' }] });
    expect(forgeHostsFrom([])).toEqual({ ok: true, value: [] });
    const refused = (v: unknown): string => {
      const r = forgeHostsFrom(v);
      expect(r.ok, JSON.stringify(v)).toBe(false);
      return r.ok ? '' : r.error;
    };
    expect(refused({ host: GHES, kind: 'github' })).toMatch(/array/);
    expect(refused([{ host: 'github.com', kind: 'github' }])).toMatch(/built in/);
    expect(refused([{ host: 'x.visualstudio.com', kind: 'github' }])).toMatch(/built in \(ado\)/);
    expect(refused([{ host: GHES, kind: 'github' }, { host: GHES.toUpperCase(), kind: 'github' }])).toMatch(/twice/);
    expect(refused([{ host: 'git.example.test', kind: 'bitbucket' }])).toMatch(/kind must be one of: github, gitlab/);
    for (const host of [`https://${GHES}`, `${GHES}:8443`, `${GHES}/o`, `u@${GHES}`, '', '-bad.test', 'a..b']) {
      expect(refused([{ host, kind: 'github' }])).toMatch(/host name/);
    }
    expect(refused([{ host: GHES, kind: 'github', token: 'x' }])).toMatch(/unknown field/);
    expect(refused(Array.from({ length: 33 }, (_, i) => ({ host: `h${i}.test`, kind: 'github' })))).toMatch(/at most 32/);
  });
});

describe('crew#2011 C1 a declared host routes to its adapter: preflight, card, revision read', () => {
  it('the credential preflight asks gh about the declared host, never github.com, and the github.com identity does not apply', async () => {
    const asked: string[] = [];
    const probe = async (host?: string) => {
      asked.push(host ?? 'github.com');
      return ['enterprise-user'];
    };
    const cred = await deliverCredentialsProbe(ORIGIN, {}, probe, 'alice', DECLARED);
    expect(cred).toMatchObject({ provider: 'github', status: 'configured', source: 'gh_login' });
    expect(cred!.message).toContain(GHES);
    expect(asked).toEqual([GHES]);
    const missing = await deliverCredentialsProbe(ORIGIN, {}, async () => [], null, DECLARED);
    expect(missing).toMatchObject({ provider: 'github', status: 'missing', missing: [`gh auth login --hostname ${GHES}`] });
    // GH_TOKEN is github.com's, and an exported GH_ENTERPRISE_TOKEN is not used (the script unsets it): only gh's own
    // sign-in for the host counts.
    expect((await deliverCredentialsProbe(ORIGIN, { GH_TOKEN: 'x' }, async () => [], null, DECLARED))!.status).toBe('missing');
    expect((await deliverCredentialsProbe(ORIGIN, { GH_ENTERPRISE_TOKEN: 'x' }, async () => [], null, DECLARED))!.status).toBe('missing');
    // Undeclared: no code half, no preflight (today's behaviour).
    expect(await deliverCredentialsProbe(ORIGIN, {}, probe, null)).toBeNull();
    expect(deliverAdapterFor(ORIGIN, DECLARED)?.adapter.id).toBe('github');
    expect(deliverAdapterFor(ORIGIN)).toBeNull();
  });

  it('the card names the repository on the declared host and promises a pull request there, not "only if gh resolves"', () => {
    const v = deliverTargetView(ORIGIN, DECLARED);
    expect(v.sentence).toContain(`o/r on ${GHES}`);
    expect(v.sentence).not.toContain('only if gh resolves');
    expect(deliverTargetView(ORIGIN).sentence).toContain('only if gh resolves');
    const card = deliverGateInstructions({ originUrl: ORIGIN, forgeHosts: DECLARED, runId: RUN_ID });
    expect(card).toContain(`o/r on ${GHES}`);
  });

  it('a revision on the declared host reads its pull request with gh, pinned to the consented repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'crew-2011-view-'));
    roots.push(root);
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: root });
    const calls: string[][] = [];
    const envs: Array<Readonly<Record<string, string>> | undefined> = [];
    const gh: GhExec = async (args, opts) => {
      calls.push(args);
      envs.push(opts.env);
      return { stdout: JSON.stringify({ headRefName: 'feat/x', state: 'OPEN', isCrossRepository: false, url: `https://${GHES}/o/r/pull/4` }), stderr: '', code: 0 };
    };
    const r = await resolvePullRequest(root, 4, gh, undefined, DECLARED);
    expect(r).toEqual({ ok: true, pr: { number: 4, headRef: 'feat/x', state: 'OPEN', url: `https://${GHES}/o/r/pull/4` } });
    expect(calls[0]).toEqual(['pr', 'view', '4', '--repo', `${GHES}/o/r`, '--json', 'headRefName,state,isCrossRepository,url']);
    // gh's own sign-in for the host alone: an exported enterprise token never rides the read (to any host).
    expect(envs[0]).toEqual({ GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '', GH_HOST: GHES });
  });
});

// ── driven for real ─────────────────────────────────────────────────────────────────────────────────

interface Fx {
  root: string;
  bare: string;
  workdir: string;
  home: string;
  bin: string;
  ssh: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

/** A bare repo served over a stub ssh at `git@ghe.example.test:o/r.git`; a clone whose origin is that URL; a run
 *  worktree on `wicked/<RUN_ID>` carrying uncommitted work. */
function fixture(): Fx {
  const root = mkdtempSync(join(tmpdir(), 'crew-2011-'));
  roots.push(root);
  const bare = join(root, 'srv', 'o', 'r.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  git(seed, 'config', 'user.email', 'seed@test');
  git(seed, 'config', 'user.name', 'seed');
  writeFileSync(join(seed, 'README.md'), 'base\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', bare, 'main');
  execFileSync('git', ['clone', '-q', bare, clone]);
  git(clone, 'remote', 'set-url', 'origin', ORIGIN);
  git(clone, 'config', 'user.email', 'runner@test');
  git(clone, 'config', 'user.name', 'runner');
  git(clone, 'config', 'commit.gpgsign', 'false');
  const workdir = join(root, RUN_ID);
  git(clone, 'worktree', 'add', '-q', '-b', `wicked/${RUN_ID}`, workdir, 'main');
  mkdirSync(join(workdir, 'src'), { recursive: true });
  writeFileSync(join(workdir, 'src', 'feature.ts'), 'export const feature = 2011;\n');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(home, '.bash_profile'), `export PATH="${bin}:$PATH"\n`);
  // The stub ssh: the last argument is git's remote command (`git-receive-pack 'o/r.git'`); it runs against the bare repo.
  const ssh = join(bin, 'stub-ssh');
  writeFileSync(ssh, ['#!/bin/sh', 'for a; do last="$a"; done', 'cmd=${last%% *}', `exec $cmd '${bare}'`].join('\n'));
  chmodSync(ssh, 0o755);
  return { root, bare, workdir, home, bin, ssh };
}

/** A stub gh: `auth status --hostname <host>` signed in unless GH_STUB_SIGNED_OUT; `pr create` prints a PR URL on the
 *  declared host, or gh's "not a known GitHub host" refusal under GH_STUB_UNKNOWN_HOST. Every call is recorded, with
 *  the GH_REPO it ran under. */
function stubGh(fx: Fx): void {
  writeFileSync(
    join(fx.bin, 'gh'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$*${GH_REPO:+ [GH_REPO=$GH_REPO]}${GH_ENTERPRISE_TOKEN:+ [GH_ENTERPRISE_TOKEN]}${GITHUB_ENTERPRISE_TOKEN:+ [GITHUB_ENTERPRISE_TOKEN]}" >> "$GH_STUB_RECORD"',
      'case "$1 $2" in',
      '  "auth status") if [ -n "${GH_STUB_SIGNED_OUT:-}" ]; then echo "You are not logged into any GitHub hosts." >&2; exit 1; fi; echo "  Logged in to ghe.example.test account tester";;',
      '  "api user") echo tester;;',
      `  "api --hostname") [ "$3" = ${GHES} ] && [ "$4" = user ] && echo tester || exit 2;;`,
      `  "pr create") if [ -n "\${GH_STUB_UNKNOWN_HOST:-}" ]; then echo "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use \\\`gh auth login\\\`" >&2; exit 1; fi; echo "https://${GHES}/o/r/pull/9";;`,
      '  "pr checks") echo "[]";;',
      '  "pr view") case "$*" in *"--json state"*) echo OPEN;; *) echo main;; esac;;',
      '  "pr comment") echo commented;;',
      '  "api repos/o/r/rules/branches/main") echo "[]";;',
      '  "api repos/o/r/branches/main") echo "{}";;',
      '  *) echo "gh: unexpected $*" >&2; exit 2;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(join(fx.bin, 'gh'), 0o755);
}

interface Run {
  status: number;
  output: string;
  outcome: string | null;
  ghCalls: string[];
}

async function runDeliver(fx: Fx, script: DeliverScriptOptions, env: Record<string, string> = {}): Promise<Run> {
  const record = join(fx.root, `gh-calls-${Math.random().toString(16).slice(2)}`);
  const res = await new Promise<{ status: number; out: string }>((resolve) => {
    execFile(
      'bash',
      ['-lc', deliverPrScript('feat: crew#2011 declared host', { runId: RUN_ID, nonce: NONCE, originUrl: ORIGIN, ...script })],
      {
        cwd: fx.workdir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, HOME: fx.home, GH_STUB_RECORD: record, GH_ACCOUNT: '', GH_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GIT_SSH_COMMAND: fx.ssh, WICKED_DELIVER_VERIFIED_BASE: '', WICKED_DELIVER_CHECKS_TIMEOUT_SECS: '5', ...env },
      },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        resolve({ status: err === null ? 0 : typeof code === 'number' ? code : -1, out: `${stdout}${stderr}` });
      },
    );
  });
  const ghCalls = existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean) : [];
  return { status: res.status, output: res.out, outcome: trustedOutcomeIn(res.out, NONCE), ghCalls };
}

const remoteHasRunBranch = (fx: Fx): boolean => git(fx.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').includes(`wicked/${RUN_ID}`);

/** Nothing was staged or committed: the index matches HEAD, HEAD is still main's commit, and the work is untracked. */
function expectNothingStaged(fx: Fx): void {
  expect(git(fx.workdir, 'diff', '--cached', '--name-only')).toBe('');
  expect(git(fx.workdir, 'rev-parse', 'HEAD')).toBe(git(fx.bare, 'rev-parse', 'main'));
  expect(git(fx.workdir, 'status', '--porcelain', '--untracked-files=all')).toContain('?? src/feature.ts');
  expect(remoteHasRunBranch(fx)).toBe(false);
}

describe('crew#2011 C1 the deliver script on a declared host, driven for real', () => {
  it('DELIVERED: preflights gh on the declared host, pushes, and opens the pull request pinned to the repository there', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, { forgeHosts: DECLARED });
    expect(r.outcome, r.output).toBe('pr');
    expect(r.status).toBe(0);
    expect(r.ghCalls).toContain(`auth status --hostname ${GHES}`);
    const create = r.ghCalls.find((c) => c.startsWith('pr create'));
    expect(create).toContain(`[GH_REPO=${GHES}/o/r]`);
    expect(remoteHasRunBranch(fx)).toBe(true);
    expect(r.output.trimEnd().split('\n').filter((l) => !l.startsWith('deliver: OUTCOME')).pop()).toBe(`https://${GHES}/o/r/pull/9`);
  });

  it('an exported enterprise token reaches no gh call and no git hook: only gh\'s own sign-in for the host is used', async () => {
    const fx = fixture();
    stubGh(fx);
    const hookLog = join(fx.root, 'hook.log');
    const hooks = join(fx.root, 'clone', '.git', 'hooks');
    writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\necho "pre-push:\${GH_ENTERPRISE_TOKEN:+GH}\${GITHUB_ENTERPRISE_TOKEN:+GITHUB}" >> '${hookLog}'\n`);
    chmodSync(join(hooks, 'pre-push'), 0o755);
    const r = await runDeliver(fx, { forgeHosts: DECLARED }, { GH_ENTERPRISE_TOKEN: 'ghe-env-value', GITHUB_ENTERPRISE_TOKEN: 'ghe-env-value' });
    expect(r.outcome, r.output).toBe('pr');
    expect(r.ghCalls.length).toBeGreaterThan(2);
    for (const c of r.ghCalls) expect(c, c).not.toMatch(/ENTERPRISE_TOKEN/);
    expect(readFileSync(hookLog, 'utf8').trim()).toBe('pre-push:');
  });

  it('gh signed out of the declared host: credentials-missing for THAT host, refused before anything is staged', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, { forgeHosts: DECLARED }, { GH_STUB_SIGNED_OUT: '1' });
    expect(r.outcome, r.output).toBe('rejected');
    expect(credentialsMissingIn(r.output)).toBe('github');
    // The run record's reading says what to set for the declared host, not github.com's GH_TOKEN.
    expect(missingCredentialsIn(r.output)).toMatchObject({ provider: 'github', status: 'missing', missing: [`gh auth login --hostname ${GHES}`] });
    expect(missingCredentialsIn('deliver: CREDENTIALS-MISSING github; deliver: PUSH-REJECTED')!.missing).toEqual(['gh auth login', 'GH_TOKEN']);
    expectNothingStaged(fx);
  });

  it('gh "not a known GitHub host" on a DECLARED host is a failure, never push-only (an undeclared host keeps push-only)', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, { forgeHosts: DECLARED }, { GH_STUB_UNKNOWN_HOST: '1' });
    expect(r.outcome, r.output).toBe('failed');
    expect(r.output).not.toContain(DELIVER_PUSHED_NO_PR_MARKER);
    expect(r.output).toContain(`declared a GitHub host`);
    // Control: the same origin, undeclared, is today's push-only delivery.
    const fx2 = fixture();
    stubGh(fx2);
    const u = await runDeliver(fx2, {}, { GH_STUB_UNKNOWN_HOST: '1' });
    expect(u.outcome, u.output).toBe('pushed');
    expect(u.output).toContain(DELIVER_PUSHED_NO_PR_MARKER);
  });

  for (const [what, urls] of [
    ['another host', ['git@other.example.test:o/r.git']],
    ['another repository on the same host', [`git@${GHES}:o/other.git`]],
    ['a second push URL besides the consented one', [ORIGIN, 'git@other.example.test:o/r.git']],
  ] as const) {
    it(`origin re-pointed to ${what} since approval: refused before anything is staged`, async () => {
      const fx = fixture();
      stubGh(fx);
      for (const u of urls) git(fx.workdir, 'config', '--add', 'remote.origin.pushurl', u);
      const r = await runDeliver(fx, { forgeHosts: DECLARED });
      expect(r.outcome, r.output).toBe('failed');
      expect(r.output).toContain(`no longer points at o/r on ${GHES}`);
      expect(r.ghCalls.some((c) => c.startsWith('pr create'))).toBe(false);
      expectNothingStaged(fx);
    });
  }

  it('an origin on the declared host that names no owner/repository: refused before staging, and told to relaunch (a retry refuses the same way)', async () => {
    const fx = fixture();
    stubGh(fx);
    const bad = `git@${GHES}:r.git`;
    git(fx.workdir, 'remote', 'set-url', 'origin', bad);
    expect(deliverTargetView(bad, DECLARED).sentence).toMatch(/relaunch/);
    const r = await runDeliver(fx, { forgeHosts: DECLARED, originUrl: bad });
    expect(r.outcome, r.output).toBe('failed');
    expect(r.output).toContain('names no owner/repository there');
    expect(r.output).toMatch(/reject, point origin at <owner>\/<repo> on ghe\.example\.test, and relaunch/);
    expectNothingStaged(fx);
  });

  it('REVISION on the declared host: pushes onto the PR branch, and reads and comments on that PR in the consented repository', async () => {
    const fx = fixture();
    stubGh(fx);
    git(fx.bare, 'branch', 'feat/x', 'main');
    const r = await runDeliver(fx, { forgeHosts: DECLARED, revisesPr: { number: 4, headRef: 'feat/x', url: `https://${GHES}/o/r/pull/4` } });
    expect(r.outcome, r.output).toBe('pr');
    expect(git(fx.bare, 'rev-parse', 'feat/x')).not.toBe(git(fx.bare, 'rev-parse', 'main'));
    const view = r.ghCalls.find((c) => c.startsWith('pr view 4'));
    const comment = r.ghCalls.find((c) => c.startsWith('pr comment 4'));
    expect(view).toContain(`[GH_REPO=${GHES}/o/r]`);
    expect(comment).toContain(`[GH_REPO=${GHES}/o/r]`);
    expect(r.ghCalls.some((c) => c.startsWith('pr create'))).toBe(false);
  });

  it('an undeclared origin composes byte-for-byte the script it composed before the seam (no declared-host line)', () => {
    for (const originUrl of ['https://github.com/o/r.git', ORIGIN, 'https://dev.azure.com/org/proj/_git/repo', '/srv/git/r.git']) {
      const opts = { runId: RUN_ID, nonce: NONCE, originUrl };
      const a = deliverPrScript('feat: x', opts);
      expect(deliverPrScript('feat: x', { ...opts, forgeHosts: DECLARED.filter((d) => !originUrl.includes(d.host)) })).toBe(a);
      expect(a).not.toMatch(/FHOST|FREPO|ENTERPRISE_TOKEN/);
    }
  });
});

describe('crew#2011 C1 forgeHosts setting: PUT/GET /settings and the settings.json loader', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  function memoryAdapter(): CoreAdapter {
    let store: SystemSettings = { graphNodeLimit: 150 };
    return {
      getSettings: async () => ({ ...store }),
      updateSettings: async (patch: Partial<SystemSettings>) => {
        store = { ...store, ...patch };
        return { ...store };
      },
    } as unknown as CoreAdapter;
  }

  it('stores the validated list, serves it back, and answers a refused value with a 400 naming why', async () => {
    app = Fastify({ logger: false });
    registerRoutes(app, memoryAdapter(), new GateCache(), new ElicitationCache());
    const put = await app.inject({ method: 'PUT', url: '/api/v1/settings', payload: { forgeHosts: [{ host: 'GHE.example.test', kind: 'github' }] } });
    expect(put.statusCode, put.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/settings' })).json().settings.forgeHosts).toEqual(DECLARED);
    const bad = await app.inject({ method: 'PUT', url: '/api/v1/settings', payload: { forgeHosts: [{ host: 'gitlab.com', kind: 'github' }] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/built in \(gitlab\)/);
    expect((await app.inject({ method: 'GET', url: '/api/v1/settings' })).json().settings.forgeHosts).toEqual(DECLARED);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/settings', payload: { forgeHosts: [] } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/settings' })).json().settings.forgeHosts).toEqual([]);
  });

  describe('a hand-edited settings.json', () => {
    const saved = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'crew-2011-settings-'));
      roots.push(home);
      process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(home, 'settings.json');
    });
    afterEach(() => {
      if (saved === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
      else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = saved;
    });
    const read = async (forgeHosts: unknown): Promise<SystemSettings> => {
      const file = settingsFilePath();
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ graphNodeLimit: 150, forgeHosts }));
      return CoreAdapter.prototype.getSettings.call(Object.create(CoreAdapter.prototype) as CoreAdapter);
    };

    it('keeps a valid list, normalised; drops the whole value the API would refuse, never half of it', async () => {
      expect((await read([{ host: 'GHE.Example.Test', kind: 'github' }])).forgeHosts).toEqual(DECLARED);
      for (const bad of [[{ host: GHES, kind: 'github' }, { host: 'github.com', kind: 'github' }], [{ host: GHES, kind: 'bitbucket' }], { host: GHES, kind: 'github' }, 'ghe.example.test']) {
        const got = await read(bad);
        expect(Object.hasOwn(got, 'forgeHosts'), JSON.stringify(bad)).toBe(false);
        expect(got.graphNodeLimit).toBe(150);
      }
    });
  });
});

// crew#2032: when the daemon cannot establish its declared forge hosts (settings.json unreadable or unparseable, or a
// forgeHosts value the validator refuses), a delivery whose origin is on a host the built-in table does not name
// REFUSES ("settings unreadable, declared hosts unknown") instead of composing as if nothing were declared. Fail
// closed, no fallback. A built-in host and a local path are unaffected, byte for byte.
const UNKNOWN = null;
const UNREADABLE = /settings unreadable, declared hosts unknown/;

describe('crew#2032 declared forge hosts unknown: a delivery to a host that is not built in refuses', () => {
  it('the deliver script refuses before anything is staged, and no gh call opens a pull request', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, { forgeHosts: UNKNOWN });
    expect(r.status, r.output).not.toBe(0);
    expect(r.outcome, r.output).not.toBe('pr');
    expect(r.outcome, r.output).not.toBe('pushed');
    expect(r.output).toMatch(UNREADABLE);
    expect(r.output).toContain(GHES);
    expect(r.ghCalls).toEqual([]);
    expectNothingStaged(fx);
  });

  it('a revision on that host refuses the same way, before its pull request is read or pushed onto', async () => {
    const fx = fixture();
    stubGh(fx);
    git(fx.bare, 'branch', 'feat/x', 'main');
    const r = await runDeliver(fx, { forgeHosts: UNKNOWN, revisesPr: { number: 4, headRef: 'feat/x', url: `https://${GHES}/o/r/pull/4` } });
    expect(r.status, r.output).not.toBe(0);
    expect(r.output).toMatch(UNREADABLE);
    expect(r.ghCalls).toEqual([]);
    expect(git(fx.bare, 'rev-parse', 'feat/x')).toBe(git(fx.bare, 'rev-parse', 'main'));
  });

  it('a built-in host, an Azure DevOps origin and a local path compose byte for byte as with nothing declared', () => {
    for (const originUrl of ['https://github.com/o/r.git', 'git@github.com:o/r.git', 'https://dev.azure.com/org/proj/_git/repo', '/srv/git/r.git']) {
      const opts = { runId: RUN_ID, nonce: NONCE, originUrl };
      expect(deliverPrScript('feat: x', { ...opts, forgeHosts: UNKNOWN }), originUrl).toBe(deliverPrScript('feat: x', opts));
      expect(deliverTargetView(originUrl, UNKNOWN), originUrl).toEqual(deliverTargetView(originUrl, []));
    }
  });

  it('the card says so up front, naming the host', () => {
    const s = deliverTargetView(ORIGIN, UNKNOWN).sentence;
    expect(s).toMatch(UNREADABLE);
    expect(s).toContain(GHES);
    expect(s).not.toMatch(/opens a pull request/);
  });

  it('the revision read refuses without asking gh', async () => {
    const fx = fixture();
    const calls: string[][] = [];
    const exec: GhExec = async (args) => {
      calls.push(args);
      return { stdout: '{}', stderr: '', code: 0 };
    };
    const r = await resolvePullRequest(fx.workdir, 9, exec, undefined, UNKNOWN);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).toMatch(UNREADABLE);
    expect(calls).toEqual([]);
  });

  for (const [what, declaredForgeHosts] of [
    ['answers unknown', async () => null],
    ['throws', async () => Promise.reject(new Error('settings.json: EACCES'))],
  ] as const) {
    it(`GET /repos/:id/deliver-target: a forge-host read that ${what} leaves the hosts unknown, never "none declared"`, async () => {
      const fx = fixture();
      const adapter = {
        listRepos: async () => [{ id: 'r', name: 'r', root_path: fx.workdir }],
        getSettings: async () => {
          throw new Error('settings.json: Unexpected token');
        },
        declaredForgeHosts,
      } as unknown as CoreAdapter;
      const app = Fastify({ logger: false });
      try {
        registerRoutes(app, adapter, new GateCache(), new ElicitationCache());
        const res = await app.inject({ method: 'GET', url: '/api/v1/repos/r/deliver-target' });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().sentence).toMatch(UNREADABLE);
      } finally {
        await app.close();
      }
    });
  }

  describe('CoreAdapter.declaredForgeHosts', () => {
    const saved = process.env['WICKED_CREW_SYSTEM_SETTINGS'];
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'crew-2032-settings-'));
      roots.push(home);
      process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(home, 'settings.json');
    });
    afterEach(() => {
      if (saved === undefined) delete process.env['WICKED_CREW_SYSTEM_SETTINGS'];
      else process.env['WICKED_CREW_SYSTEM_SETTINGS'] = saved;
    });
    const declared = async (body: string | null): Promise<ForgeHost[] | null> => {
      if (body !== null) writeFileSync(settingsFilePath(), body);
      return (Object.create(CoreAdapter.prototype) as CoreAdapter).declaredForgeHosts();
    };

    it('a readable file answers its list; no file at all is a known "none declared"', async () => {
      expect(await declared(JSON.stringify({ forgeHosts: [{ host: GHES, kind: 'github' }] }))).toEqual(DECLARED);
      expect(await declared(JSON.stringify({ graphNodeLimit: 150 }))).toEqual([]);
    });

    it('no settings file: none declared', async () => {
      expect(await declared(null)).toEqual([]);
    });

    it('a file that does not parse, or a forgeHosts value the validator refuses: unknown (null), never []', async () => {
      expect(await declared('{"forgeHosts": [')).toBeNull();
      expect(await declared(JSON.stringify({ forgeHosts: [{ host: 'github.com', kind: 'github' }] }))).toBeNull();
    });

    it('a settings link whose target is gone is unreadable (null), not "no settings file"', async () => {
      symlinkSync(join(home, 'gone.json'), settingsFilePath());
      expect(await declared(null)).toBeNull();
    });

    it('an unrelated settings save keeps a refused forgeHosts value: the hosts stay unknown until it is fixed', async () => {
      const refused = [{ host: 'github.com', kind: 'github' }];
      writeFileSync(settingsFilePath(), JSON.stringify({ graphNodeLimit: 150, forgeHosts: refused }));
      const adapter = Object.create(CoreAdapter.prototype) as CoreAdapter;
      await adapter.updateSettings({ graphNodeLimit: 200 });
      expect(JSON.parse(readFileSync(settingsFilePath(), 'utf8'))).toMatchObject({ graphNodeLimit: 200, forgeHosts: refused });
      expect(await adapter.declaredForgeHosts()).toBeNull();
      // Replacing it is the fix: the write wins over the kept value.
      await adapter.updateSettings({ forgeHosts: DECLARED });
      expect(await adapter.declaredForgeHosts()).toEqual(DECLARED);
    });
  });
});
