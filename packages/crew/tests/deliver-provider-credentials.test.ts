// crew#720 — the Azure DevOps delivery provider, the credential preflight both providers share, and
// the final-codebase zip every delivery leaves behind — DRIVEN FOR REAL.
//
// The deliver script runs as core runs it (`bash -lc <script>`) in a run worktree. Azure DevOps is a
// local git smart-HTTP server (`git http-backend`) and a mocked REST + Entra API in THIS process,
// both of which refuse any request without the expected Authorization header; GitHub is a stub `gh`
// on a PATH we control (HOME's .bash_profile prepends it after macOS's path_helper). After each
// outcome the daemon's archiver zips the run's tree, and the zip's entries are compared with the tree
// delivery would ship: never `.git`, a gitignored file or an untracked `.env`.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DELIVER_PUSH_REJECTED_MARKER, defaultAdoHelperExec, deliverGateInstructions, deliverPrScript, resolvePullRequest, type AdoHelperExec, type DeliverScriptOptions } from '../src/core/deliver.js';
import { adoWorkItemIds } from '../src/core/deliver-text.js';
import { ADO_HELPER_JS } from '../src/core/ado-deliver-helper.js';
import {
  adoCredentials,
  adoRepoOf,
  credentialsMissingIn,
  deliverCredentialsFor,
  deliverCredentialsProbe,
  githubCredentials,
  missingCredentials,
  type AdoRepo,
} from '../src/core/deliver-credentials.js';
import { deliveryRecordFrom, prUrlFrom } from '../src/api/delivery-index.js';
import { trustedOutcomeIn } from '../src/core/deliver-triage.js';
import { CodebaseArchiveStore, archiverGitEnv } from '../src/api/codebase-archive.js';

const RUN_ID = '720ad0de-0000-4000-8000-00000000c0de';
const NONCE = 'fedcba9876543210fedcba9876543210';
const PAT = 'pat-SECRET-0123456789abcdef';
// A dummy, unsigned token built at runtime (a JWT-shaped literal would trip secret scanners).
const b64u = (o: object | string): string => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const JWT = [b64u({ alg: 'none' }), b64u({ sub: 'crew-test' }), b64u('dummy')].join('.');
const SP_SECRET = 'sp-SECRET-client-value-42';

const roots: string[] = [];
const servers: Array<{ server: Server; childrenClosed: Promise<void>[] }> = [];
afterEach(async () => {
  for (const { server, childrenClosed } of servers.splice(0)) {
    await new Promise<void>((r) => server.close(() => r()));
    await Promise.all(childrenClosed);
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

interface Fx {
  root: string;
  bare: string;
  clone: string;
  workdir: string;
  home: string;
  bin: string;
}

/**
 * A bare repo (at `<root>/srv/org/proj/_git/repo` so a smart-HTTP server can serve it at the ADO
 * path) seeded with README + a `.gitignore` that ignores `build/`; a clone on main; a run worktree
 * on `wicked/<RUN_ID>` carrying the run's UNCOMMITTED work: a new source file (the product), an
 * untracked `.env` (a secret) and a gitignored `build/out.js`.
 */
function fixture(): Fx {
  const root = mkdtempSync(join(tmpdir(), 'crew-720-'));
  roots.push(root);
  const bare = join(root, 'srv', 'org', 'proj', '_git', 'repo');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git(bare, 'config', 'http.receivepack', 'true');
  execFileSync('git', ['init', '-q', '-b', 'main', seed]);
  git(seed, 'config', 'user.email', 'seed@test');
  git(seed, 'config', 'user.name', 'seed');
  writeFileSync(join(seed, 'README.md'), 'base\n');
  writeFileSync(join(seed, '.gitignore'), 'build/\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', bare, 'main');
  execFileSync('git', ['clone', '-q', bare, clone]);
  git(clone, 'config', 'user.email', 'runner@test');
  git(clone, 'config', 'user.name', 'runner');
  git(clone, 'config', 'commit.gpgsign', 'false');
  const workdir = join(root, RUN_ID);
  git(clone, 'worktree', 'add', '-q', '-b', `wicked/${RUN_ID}`, workdir, 'main');
  mkdirSync(join(workdir, 'src'), { recursive: true });
  writeFileSync(join(workdir, 'src', 'feature.ts'), 'export const feature = 720;\n');
  writeFileSync(join(workdir, '.env'), 'API_KEY=do-not-ship\n');
  mkdirSync(join(workdir, 'build'), { recursive: true });
  writeFileSync(join(workdir, 'build', 'out.js'), 'compiled\n');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(home, '.bash_profile'), `export PATH="${bin}:$PATH"\n`);
  return { root, bare, clone, workdir, home, bin };
}

/** The files the run's tree must hold — the product, never the secret or the ignored build. */
const SHIPPED = ['.gitignore', 'README.md', 'src/feature.ts'];

/** A stub gh: `auth status` fails when GH_STUB_SIGNED_OUT is set; `api user` answers GH_STUB_LOGIN
 *  (or GH_STUB_TOKEN_LOGIN while the pinned token is exported); `auth token --user` serves a token
 *  for GH_STUB_TOKEN_FOR only; `pr create` prints a PR URL. Every call is recorded. */
function stubGh(fx: Fx): void {
  writeFileSync(
    join(fx.bin, 'gh'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$GH_STUB_RECORD"',
      'case "$1 $2" in',
      '  "auth status") if [ -n "${GH_STUB_SIGNED_OUT:-}" ]; then echo "You are not logged into any GitHub hosts." >&2; exit 1; fi; echo "  Logged in to github.com account ${GH_STUB_LOGIN:-tester}";;',
      '  "auth token") U=""; P=""; for a in "$@"; do [ "$P" = --user ] && U="$a"; P="$a"; done; if [ -n "$U" ] && [ "$U" = "${GH_STUB_TOKEN_FOR:-}" ]; then echo "tok-$U"; exit 0; fi; exit 1;;',
      '  "api user") if [ -n "${GH_TOKEN:-}" ] && [ "$GH_TOKEN" = "tok-${GH_STUB_TOKEN_FOR:-}" ]; then echo "$GH_STUB_TOKEN_LOGIN"; exit 0; fi; echo "${GH_STUB_LOGIN:-tester}";;',
      '  "pr create") echo "https://github.com/o/r/pull/9";;',
      // (crew#1623) the PR-checks watch: nothing required, so the delivery stands.
      '  "pr checks") echo "[]";;',
      '  "pr view") echo main;;',
      '  "api repos/o/r/rules/branches/main") echo "[]";;',
      '  "api repos/o/r/branches/main") echo "{}";;',
      '  *) echo "gh: unexpected $*" >&2; exit 2;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(join(fx.bin, 'gh'), 0o755);
}

/**
 * (crew#1862) A git on the script's PATH that records, for every call, the raw Azure DevOps variables it inherited, in any
 * letter case (names only, never a value) and the `core.fsmonitor` it reads, then runs the real git. A hook, filter or fsmonitor daemon a
 * git starts inherits exactly this environment.
 */
function recordGitEnv(fx: Fx): string {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const log = join(fx.root, 'git-env.log');
  writeFileSync(
    join(fx.bin, 'git'),
    [
      '#!/bin/sh',
      `N=$(env | grep -ioE '^(azure_devops_ext_pat|crew_ado_[a-z_]+)=' | tr -d '=' | sort | tr '\\n' ' ')`,
      `M=$('${realGit}' config --get core.fsmonitor || true)`,
      `printf '%s|%s|%s\\n' "$1" "$N" "$M" >> '${log}'`,
      `exec '${realGit}' "$@"`,
    ].join('\n'),
  );
  chmodSync(join(fx.bin, 'git'), 0o755);
  return log;
}

/** Every git the script ran saw no raw Azure DevOps variable and read `core.fsmonitor=false`. */
function expectHardenedGits(log: string): void {
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  expect(calls.length).toBeGreaterThan(3);
  for (const call of calls) {
    const [arg, names, fsmonitor] = call.split('|');
    expect(names!.trim(), `git ${arg}: inherited`).toBe('');
    expect(fsmonitor, `git ${arg}: core.fsmonitor`).toBe('false');
  }
}

interface Run {
  status: number;
  output: string;
  outcome: string | null;
  ghCalls: string[];
}

async function runDeliver(fx: Fx, script: DeliverScriptOptions, env: Record<string, string>, intent = 'feat: crew#720 delivery', bash = 'bash'): Promise<Run> {
  const record = join(fx.root, `gh-calls-${Math.random().toString(16).slice(2)}`);
  const res = await new Promise<{ status: number; out: string }>((resolve) => {
    execFile(
      bash,
      ['-lc', deliverPrScript(intent, { runId: RUN_ID, nonce: NONCE, ...script })],
      {
        cwd: fx.workdir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          HOME: fx.home,
          GH_STUB_RECORD: record,
          GH_ACCOUNT: '',
          GH_TOKEN: '',
          WICKED_DELIVER_VERIFIED_BASE: '',
          AZURE_DEVOPS_EXT_PAT: '',
          CREW_ADO_TENANT_ID: '',
          CREW_ADO_CLIENT_ID: '',
          CREW_ADO_CLIENT_SECRET: '',
          ...env,
        },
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

/** Archive the run's tree the way the daemon does, and read the zip's entries back. */
async function zipOf(fx: Fx, trigger: 'deliver' | 'run_end' = 'deliver', workdir: string | null = fx.workdir) {
  const store = new CodebaseArchiveStore(join(fx.root, 'artifacts'));
  const rec = await store.archive(RUN_ID, { workdir, repoRoot: fx.clone }, trigger);
  expect(rec, 'an archive was taken').not.toBeNull();
  const path = store.zipFile(RUN_ID)!;
  const entries = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' })
    .split('\n')
    .filter((l) => l !== '' && !l.endsWith('/'))
    .sort();
  const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
  expect(rec!.sha256).toBe(sha);
  return { rec: rec!, entries, path, store };
}

function expectShippedZip(entries: string[], zipPath: string): void {
  expect(entries).toEqual(SHIPPED);
  expect(entries.some((e) => e.startsWith('.git/') || e === '.env' || e.startsWith('build/'))).toBe(false);
  expect(execFileSync('unzip', ['-p', zipPath, 'src/feature.ts'], { encoding: 'utf8' })).toBe('export const feature = 720;\n');
}

// ── the mocked Azure DevOps: smart-HTTP git + REST + Entra on one loopback server ─────────────────

interface Ado {
  url: string;
  target: AdoRepo;
  prBodies: Array<{ auth: string; body: Record<string, unknown> }>;
  /** (crew#933) PATCHes of an existing PR and thread comments, by PR id. */
  patches: Array<{ id: string; body: Record<string, unknown> }>;
  threads: Array<{ id: string; body: Record<string, unknown> }>;
  tokenForms: URLSearchParams[];
  authSeen: string[];
  /** (R-B on #2109) The Authorization header of every request to another organization (`/org-b/…`), as received. */
  otherOrgAuth: string[];
}

async function mockAdo(
  fx: Fx,
  o: { auth: string; existingPr?: number; refusePush?: boolean; mint?: string; prHead?: string; prStatus?: string; redirectGit?: true },
): Promise<Ado> {
  const state: Omit<Ado, 'url' | 'target'> = { prBodies: [], patches: [], threads: [], tokenForms: [], authSeen: [], otherOrgAuth: [] };
  // As Azure DevOps does: a PR this server opened is the open PR for its branch pair from then on.
  let open = o.existingPr;
  const childrenClosed: Promise<void>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const auth = String(req.headers['authorization'] ?? '');
      if (u.pathname === '/tenant-1/oauth2/v2.0/token' && req.method === 'POST') {
        const form = new URLSearchParams(body.toString('utf8'));
        state.tokenForms.push(form);
        const ok = form.get('client_secret') === SP_SECRET && form.get('scope') === '499b84ac-1321-427f-aa17-267ca6975798/.default';
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { access_token: o.mint ?? JWT, expires_in: 3600 } : { error: 'invalid_client' }));
        return;
      }
      // (R-B on #2109) `redirectGit`: the repository answers every git request with a 302 to another organization's path.
      if (u.pathname.startsWith('/org-b/')) {
        state.otherOrgAuth.push(auth);
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (o.redirectGit === true && u.pathname.startsWith('/org/proj/_git/repo/')) {
        res.writeHead(302, { location: `${u.pathname.replace('/org/', '/org-b/')}${u.search}` });
        res.end();
        return;
      }
      state.authSeen.push(auth);
      if (auth !== o.auth) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="ado"' });
        res.end('unauthorized');
        return;
      }
      const one = /^\/org\/proj\/_apis\/git\/repositories\/repo\/pullrequests\/(\d+)$/i.exec(u.pathname);
      if (one !== null && req.method === 'PATCH') {
        state.patches.push({ id: one[1]!, body: JSON.parse(body.toString('utf8')) as Record<string, unknown> });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pullRequestId: Number(one[1]) }));
        return;
      }
      if (one !== null && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pullRequestId: Number(one[1]), status: o.prStatus ?? 'active', sourceRefName: `refs/heads/${o.prHead ?? 'feature/x'}`, targetRefName: 'refs/heads/main' }));
        return;
      }
      const thread = /^\/org\/proj\/_apis\/git\/repositories\/repo\/pullRequests\/(\d+)\/threads$/.exec(u.pathname);
      if (thread !== null && req.method === 'POST') {
        state.threads.push({ id: thread[1]!, body: JSON.parse(body.toString('utf8')) as Record<string, unknown> });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 1 }));
        return;
      }
      if (u.pathname === '/org/proj/_apis/git/repositories/repo/pullrequests') {
        if (req.method === 'POST') {
          state.prBodies.push({ auth, body: JSON.parse(body.toString('utf8')) as Record<string, unknown> });
          if (open !== undefined) {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ message: 'TF401179: An active pull request for the source and target branch already exists.' }));
            return;
          }
          open = 77;
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ pullRequestId: 77 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            value:
              open === undefined
                ? []
                : [{ pullRequestId: open, status: 'active', sourceRefName: u.searchParams.get('searchCriteria.sourceRefName'), targetRefName: 'refs/heads/main' }],
          }),
        );
        return;
      }
      if (u.pathname.startsWith('/org/proj/_git/repo/')) {
        if (o.refusePush === true && (u.searchParams.get('service') === 'git-receive-pack' || u.pathname.endsWith('/git-receive-pack'))) {
          res.writeHead(403);
          res.end('TF401027: You need the Git GenericContribute permission to perform this action.');
          return;
        }
        // CGI: git http-backend serves the bare repo under GIT_PROJECT_ROOT.
        const cgi = spawn('git', ['http-backend'], {
          env: {
            ...process.env,
            GIT_PROJECT_ROOT: join(fx.root, 'srv'),
            GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: u.pathname,
            QUERY_STRING: u.search.replace(/^\?/, ''),
            REQUEST_METHOD: req.method ?? 'GET',
            CONTENT_TYPE: String(req.headers['content-type'] ?? ''),
            HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
            REMOTE_USER: 'crew',
            REMOTE_ADDR: '127.0.0.1',
          },
        });
        childrenClosed.push(new Promise<void>((resolve) => cgi.once('close', () => resolve())));
        cgi.stdin.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE') throw error;
        });
        const out: Buffer[] = [];
        cgi.stdout.on('data', (c: Buffer) => out.push(c));
        cgi.on('close', () => {
          const all = Buffer.concat(out);
          const sep = all.indexOf('\r\n\r\n');
          const head = all.subarray(0, sep).toString('utf8');
          const headers: Record<string, string> = {};
          let status = 200;
          for (const line of head.split('\r\n')) {
            const at = line.indexOf(':');
            if (at < 0) continue;
            const k = line.slice(0, at).trim();
            const val = line.slice(at + 1).trim();
            if (k.toLowerCase() === 'status') status = Number.parseInt(val, 10);
            else headers[k] = val;
          }
          res.writeHead(status, headers);
          res.end(all.subarray(sep + 4));
        });
        cgi.stdin.end(body);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  servers.push({ server, childrenClosed });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  const gitUrl = `${url}/org/proj/_git/repo`;
  // The worktree's origin IS the served repository (the drift check compares them).
  git(fx.clone, 'remote', 'set-url', 'origin', gitUrl);
  return {
    url,
    // Pushes + REST go to the loopback server; the PR's web URL is the production shape.
    target: { org: 'org', project: 'proj', repo: 'repo', gitUrl, apiBase: `${url}/org/proj/_apis/git/repositories/repo`, webUrl: 'https://dev.azure.com/org/proj/_git/repo', loginBase: url },
    ...state,
  } as Ado;
}

function bareBranches(fx: Fx): string[] {
  return git(fx.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean);
}

function expectNoSecret(text: string): void {
  for (const s of [PAT, Buffer.from(`:${PAT}`).toString('base64'), JWT, SP_SECRET]) expect(text).not.toContain(s);
}

describe('crew#1490 mock Azure DevOps CGI lifecycle', () => {
  it('handles repeated large POSTs when git http-backend exits without reading stdin', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const body = 'x'.repeat(4 * 1024 * 1024);

    for (let i = 0; i < 20; i++) {
      const response = await fetch(`${ado.url}/org/proj/_git/repo/not-found`, {
        method: 'POST',
        headers: { authorization: auth },
        body,
      });
      await response.text();
      expect(response.status).toBe(404);
    }
  });
});

// ── pure: parsing, preflight, card, parsers ──────────────────────────────────────────────────────

describe('crew#720 provider + credentials (pure)', () => {
  it('names the Azure DevOps repository of every spelling Azure DevOps hands out, and nothing looser', () => {
    for (const url of [
      'https://dev.azure.com/org/proj/_git/repo',
      'https://org@dev.azure.com/org/proj/_git/repo',
      'https://org.visualstudio.com/proj/_git/repo',
      'https://org.visualstudio.com/DefaultCollection/proj/_git/repo.git',
      'git@ssh.dev.azure.com:v3/org/proj/repo',
      'org@vs-ssh.visualstudio.com:v3/org/proj/repo',
    ]) {
      const r = adoRepoOf(url);
      expect(r, url).not.toBeNull();
      expect(r!.gitUrl).toBe('https://dev.azure.com/org/proj/_git/repo');
      expect(r!.apiBase).toBe('https://dev.azure.com/org/proj/_apis/git/repositories/repo');
    }
    for (const url of ['https://dev.azure.com/org/proj', 'https://evil.example/dev.azure.com/org/proj/_git/repo', 'http://dev.azure.com/org/proj/_git/repo', 'https://github.com/o/r', '/local/path', '']) {
      expect(adoRepoOf(url), url).toBeNull();
    }
  });

  it('the helper canonicalises origin URLs the same way (drift check parity)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-720-helper-'));
    roots.push(dir);
    const helper = join(dir, 'ado.mjs');
    writeFileSync(helper, ADO_HELPER_JS);
    const same = (...urls: string[]): boolean => {
      try {
        execFileSync(process.execPath, [helper, 'same', 'https://dev.azure.com/org/proj/_git/repo', urls.join('\n')]);
        return true;
      } catch {
        return false;
      }
    };
    expect(same('https://org@dev.azure.com/org/proj/_git/repo', 'git@ssh.dev.azure.com:v3/org/proj/repo')).toBe(true);
    expect(same('https://org.visualstudio.com/DefaultCollection/proj/_git/repo')).toBe(true);
    expect(same('https://dev.azure.com/org/proj/_git/repo', 'https://dev.azure.com/org/proj/_git/other')).toBe(false);
    expect(same('https://evil.example/org/proj/_git/repo')).toBe(false);
    expect(same()).toBe(false);
  });

  it('one shape for both providers: configured / missing, presence only', () => {
    expect(adoCredentials({ CREW_ADO_TENANT_ID: 't', CREW_ADO_CLIENT_ID: 'c', CREW_ADO_CLIENT_SECRET: 's' })).toMatchObject({ provider: 'azure_devops', status: 'configured', source: 'service_principal' });
    expect(adoCredentials({ AZURE_DEVOPS_EXT_PAT: 'p' })).toMatchObject({ status: 'configured', source: 'pat' });
    const ado = adoCredentials({ CREW_ADO_TENANT_ID: 't' });
    expect(ado).toMatchObject({ status: 'missing', source: null, missing: ['CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET', 'AZURE_DEVOPS_EXT_PAT'] });
    expect(ado.message).toMatch(/^Azure DevOps credentials not configured/);
    expect(githubCredentials({ GH_TOKEN: 'x' }, [])).toMatchObject({ provider: 'github', status: 'configured', source: 'gh_token' });
    expect(githubCredentials({}, ['alice'])).toMatchObject({ status: 'configured', source: 'gh_login' });
    expect(githubCredentials({}, null)).toMatchObject({ status: 'unknown' });
    const gh = githubCredentials({}, 'absent');
    expect(gh).toMatchObject({ status: 'missing', missing: ['gh auth login', 'GH_TOKEN'] });
    expect(gh.message).toMatch(/^GitHub credentials not configured: gh is not installed/);
    expect(githubCredentials({}, []).message).toMatch(/gh is not signed in to github.com/);
    expect(deliverCredentialsFor('/local/path', {}, [])).toBeNull();
    expect(missingCredentials('github').status).toBe('missing');
  });

  it('the probe runs gh only for a github.com origin with no GH_TOKEN', async () => {
    let probed = 0;
    const probe = async (): Promise<string[] | 'absent'> => {
      probed += 1;
      return 'absent';
    };
    expect((await deliverCredentialsProbe('https://github.com/o/r', {}, probe))?.status).toBe('missing');
    expect((await deliverCredentialsProbe('https://github.com/o/r', { GH_TOKEN: 't' }, probe))?.status).toBe('configured');
    expect((await deliverCredentialsProbe('https://dev.azure.com/o/p/_git/r', {}, probe))?.provider).toBe('azure_devops');
    expect(await deliverCredentialsProbe('/srv/repo.git', {}, probe)).toBeNull();
    expect(probed).toBe(1);
  });

  it('the gate card says "<provider> credentials not configured" BEFORE approval', () => {
    const gh = deliverGateInstructions({ originUrl: 'https://github.com/o/r', runId: RUN_ID, credentials: githubCredentials({}, []) });
    expect(gh).toContain('GitHub credentials not configured');
    expect(gh).toContain('gh auth login');
    const ado = deliverGateInstructions({ originUrl: 'https://dev.azure.com/org/proj/_git/repo', runId: RUN_ID, credentials: adoCredentials({}) });
    expect(ado).toContain('on Azure DevOps and opens a pull request there');
    expect(ado).toContain('Azure DevOps credentials not configured: no Azure DevOps connection for this organization holds a credential on this machine, and neither CREW_ADO_TENANT_ID, CREW_ADO_CLIENT_ID, CREW_ADO_CLIENT_SECRET (a service principal) nor AZURE_DEVOPS_EXT_PAT');
    expect(ado).not.toMatch(/\bgh\b/);
    expect(deliverGateInstructions({ originUrl: 'https://dev.azure.com/org/proj/_git/repo', credentials: adoCredentials({ AZURE_DEVOPS_EXT_PAT: 'p' }) })).toContain('personal access token');
  });

  it('parsers: an ADO PR URL is a delivery; Azure Repos\' push hint is not; the refusal line names the provider', () => {
    expect(prUrlFrom('remote: https://dev.azure.com/o/p/_git/r/pullrequestcreate?sourceRef=x\n')).toBeNull();
    expect(deliveryRecordFrom('pushed\nhttps://dev.azure.com/o/p/_git/r/pullrequest/12\n')).toEqual({ url: 'https://dev.azure.com/o/p/_git/r/pullrequest/12' });
    expect(credentialsMissingIn('x\ndeliver: CREDENTIALS-MISSING azure_devops; deliver: PUSH-REJECTED\n')).toBe('azure_devops');
    expect(credentialsMissingIn('deliver: pushed')).toBeNull();
  });

  it('(crew#933) a revision of an Azure DevOps pull request composes; its URL must be an Azure DevOps PR URL', () => {
    const script = deliverPrScript('x', { originUrl: 'https://dev.azure.com/org/proj/_git/repo', revisesPr: { number: 3, headRef: 'wicked/a', url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/3' } });
    expect(script).toContain("TARGET='wicked/a'");
    expect(() =>
      deliverPrScript('x', { originUrl: 'https://dev.azure.com/org/proj/_git/repo', revisesPr: { number: 3, headRef: 'wicked/a', url: "https://dev.azure.com/o/p/_git/r/pullrequest/3'; echo x" } }),
    ).toThrow(/not a pull request URL/);
    // Bound to THIS repository and number: another organisation's PR, another number, a GitHub URL.
    for (const url of ['https://dev.azure.com/other/proj/_git/repo/pullrequest/3', 'https://dev.azure.com/org/proj/_git/repo/pullrequest/4', 'https://github.com/o/r/pull/3']) {
      expect(() => deliverPrScript('x', { originUrl: 'https://dev.azure.com/org/proj/_git/repo', revisesPr: { number: 3, headRef: 'wicked/a', url } }), url).toThrow(
        /is not pull request #3 of the repository this delivery pushes to/,
      );
    }
    // …and a GitHub delivery never revises an Azure DevOps URL.
    expect(() => deliverPrScript('x', { originUrl: 'https://github.com/o/r.git', revisesPr: { number: 3, headRef: 'wicked/a', url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/3' } })).toThrow(
      /is not pull request #3/,
    );
  });

  it('(crew#933) AB#<id> mentions are the Azure Boards work items, in order, deduplicated, never glued to a word', () => {
    expect(adoWorkItemIds('Fixes AB#123 and ab#45; see AB#123, xAB#9, AB#0')).toEqual(['123', '45']);
    expect(adoWorkItemIds('fix #12')).toEqual([]);
    // Baked as digits only on an Azure DevOps delivery; nothing on a GitHub one.
    expect(deliverPrScript('Fixes AB#7', { originUrl: 'https://dev.azure.com/org/proj/_git/repo' })).toContain("ADOWI='7'");
    expect(deliverPrScript('Fixes AB#7', { originUrl: 'https://github.com/o/r.git' })).toContain("ADOWI=''");
  });
});

// ── driven for real: every outcome, both providers, and the zip in each ─────────────────────────

describe('crew#720 deliver, driven for real — Azure DevOps', () => {
  it('MISSING CREDENTIALS: refused before anything is staged, parks recoverably, the zip holds the work', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}` });
    const r = await runDeliver(fx, { adoTarget: ado.target }, {});
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain('Azure DevOps credentials not configured');
    expect(r.output).toContain(`deliver: CREDENTIALS-MISSING azure_devops; ${DELIVER_PUSH_REJECTED_MARKER}`);
    expect(credentialsMissingIn(r.output)).toBe('azure_devops');
    expect(r.ghCalls).toEqual([]);
    expect(ado.authSeen).toEqual([]); // nothing reached the remote
    expect(bareBranches(fx)).toEqual(['main']);
    expect(git(fx.workdir, 'rev-list', '--count', 'main..HEAD').trim()).toBe('0'); // nothing committed
    const { entries, path } = await zipOf(fx);
    expectShippedZip(entries, path);
  }, 60_000);

  it('PAT: pushes over smart HTTP with the scoped header, opens the PR through REST, and leaks nothing', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    // (crew#1142) The Azure DevOps helper's directory is made under TMPDIR: macOS `mktemp` ignores
    // TMPDIR without a template, and a sandbox that allows only its private TMPDIR refused it.
    const realMktemp = execFileSync('sh', ['-c', 'command -v mktemp'], { encoding: 'utf8' }).trim();
    const mktempLog = join(fx.root, 'mktemp.log');
    writeFileSync(join(fx.bin, 'mktemp'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${mktempLog}'\nexec '${realMktemp}' "$@"\n`);
    chmodSync(join(fx.bin, 'mktemp'), 0o755);
    const tmp = join(fx.root, 'private-tmp');
    mkdirSync(tmp, { recursive: true });
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT, TMPDIR: tmp });
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    const mktempCalls = readFileSync(mktempLog, 'utf8').trim().split('\n');
    expect(mktempCalls).toContain(`-d ${tmp}/wicked-deliver.XXXXXX`);
    for (const c of mktempCalls) expect(c.endsWith('/wicked-deliver.XXXXXX') && c.includes(tmp), mktempCalls.join(' | ')).toBe(true);
    expect(deliveryRecordFrom(r.output)).toEqual({ url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/77' });
    expect(bareBranches(fx).sort()).toEqual(['main', `wicked/${RUN_ID}`]);
    expect(ado.prBodies).toHaveLength(1);
    expect(ado.prBodies[0]!.body).toMatchObject({ sourceRefName: `refs/heads/wicked/${RUN_ID}`, targetRefName: 'refs/heads/main', title: 'feat: crew#720 delivery' });
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    expect(r.ghCalls).toEqual([]);
    expectNoSecret(r.output);
    // The pushed tree is the shipped tree, and the zip equals it.
    const pushed = git(fx.bare, 'ls-tree', '-r', '--name-only', `wicked/${RUN_ID}`).split('\n').filter(Boolean).sort();
    expect(pushed).toEqual(SHIPPED);
    const { entries, path, rec } = await zipOf(fx);
    expectShippedZip(entries, path);
    expect(rec.tree).toBe(git(fx.bare, 'rev-parse', `wicked/${RUN_ID}^{tree}`).trim());
    // Nothing of the credential was written into the clone's config.
    expect(readFileSync(join(fx.clone, '.git', 'config'), 'utf8')).not.toContain('extraHeader');
  }, 60_000);

  it('(crew#1862) no git the script runs, before or after the header is minted, inherits the raw credential or runs with fsmonitor on', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const log = recordGitEnv(fx);
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    expectHardenedGits(log);
    expectNoSecret(readFileSync(log, 'utf8'));
  }, 60_000);

  it('SERVICE PRINCIPAL: mints an Entra token (secret only in the form body) and uses it as Bearer for git and REST', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Bearer ${JWT}` });
    const r = await runDeliver(fx, { adoTarget: ado.target }, { CREW_ADO_TENANT_ID: 'tenant-1', CREW_ADO_CLIENT_ID: 'client-1', CREW_ADO_CLIENT_SECRET: SP_SECRET });
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(ado.tokenForms).toHaveLength(1);
    expect(ado.tokenForms[0]!.get('grant_type')).toBe('client_credentials');
    expect(ado.tokenForms[0]!.get('client_id')).toBe('client-1');
    expect(ado.prBodies[0]!.auth).toBe(`Bearer ${JWT}`);
    expectNoSecret(r.output);
  }, 60_000);

  it('a PR already open for this branch pair is ADOPTED (a retry after the push landed) and its title + description are updated (crew#933)', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`, existingPr: 41 });
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status, r.output).toBe(0);
    expect(r.output).toContain('already exists');
    expect(prUrlFrom(r.output)).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/41');
    expect(r.output).toContain('deliver: updated the title and description of pull request 41 for this attempt');
    expect(ado.patches).toHaveLength(1);
    expect(ado.patches[0]).toMatchObject({ id: '41', body: { title: 'feat: crew#720 delivery' } });
    expect(String(ado.patches[0]!.body['description'])).toContain('## Intent');
    expectNoSecret(r.output);
  }, 60_000);

  it('(crew#933) AB# work items in the intent are linked on the pull request it opens', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}` });
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT }, 'feat: board item delivery\n\nFixes AB#123, refs AB#45');
    expect(r.status, r.output).toBe(0);
    expect(ado.prBodies[0]!.body['workItemRefs']).toEqual([{ id: '123' }, { id: '45' }]);
    // …and the mention rides the description as written.
    expect(String(ado.prBodies[0]!.body['description'])).toContain('AB#123');
  }, 120_000);

  it('(crew#933) REVISION: pushes onto the Azure DevOps PR head branch, opens no PR, comments the run record as a thread', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    // The PR's head: one commit on top of main on the served repo; the run is based on it.
    git(fx.clone, 'checkout', '-q', '-b', 'feature/x', 'main');
    writeFileSync(join(fx.clone, 'pr.txt'), 'the prior run\n');
    git(fx.clone, 'add', 'pr.txt');
    git(fx.clone, 'commit', '-qm', 'the prior run');
    git(fx.clone, 'push', '-q', fx.bare, 'feature/x');
    git(fx.clone, 'checkout', '-q', 'main');
    const prHead = git(fx.bare, 'rev-parse', 'feature/x').trim();
    git(fx.workdir, 'stash', '-q', '-u');
    git(fx.workdir, 'reset', '-q', '--hard', prHead);
    git(fx.workdir, 'stash', 'pop', '-q');
    const ado = await mockAdo(fx, { auth, prHead: 'feature/x' });
    const url = 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9';
    const r = await runDeliver(fx, { adoTarget: ado.target, revisesPr: { number: 9, headRef: 'feature/x', url } }, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status, r.output).toBe(0);
    expect(r.output.trimEnd().split('\n').filter((l) => !l.startsWith('deliver: OUTCOME')).pop()).toBe(url);
    expect(ado.prBodies).toEqual([]);
    expect(git(fx.bare, 'rev-list', '--count', `${prHead}..feature/x`).trim()).toBe('1');
    expect(bareBranches(fx)).not.toContain(`wicked/${RUN_ID}`);
    expect(r.output).toContain('deliver: pull request #9 is OPEN');
    expect(ado.threads).toHaveLength(1);
    expect(ado.threads[0]!.id).toBe('9');
    expect(JSON.stringify(ado.threads[0]!.body)).toContain('## Intent');
    expectNoSecret(r.output);
  }, 120_000);

  it('(crew#933) the launch resolves an Azure DevOps PR through its REST API (head branch, state, URL)', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`, prHead: 'feature/x' });
    // The real helper, the mocked REST: `view` mints its own header from the environment.
    // Every ADO credential the helper could read is pinned for the test (a configured machine's
    // service principal must never reach the loopback token endpoint).
    const names = ['AZURE_DEVOPS_EXT_PAT', 'CREW_ADO_TENANT_ID', 'CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET'];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) delete process.env[n];
    process.env['AZURE_DEVOPS_EXT_PAT'] = PAT;
    try {
      const adoExec: AdoHelperExec = (args, opts) =>
        defaultAdoHelperExec(args[0] === 'view' ? ['view', ado.target.loginBase, ado.target.apiBase, ado.target.webUrl, args[4]!] : args, opts);
      git(fx.clone, 'remote', 'set-url', 'origin', 'https://dev.azure.com/org/proj/_git/repo');
      const res = await resolvePullRequest(fx.clone, 9, undefined, adoExec);
      expect(res).toEqual({ ok: true, pr: { number: 9, headRef: 'feature/x', url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9', state: 'OPEN' } });
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
  }, 60_000);

  it('REFUSED PUSH (403): committed, nothing on the remote, parks recoverably; the zip holds the committed tree', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`, refusePush: true });
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain(DELIVER_PUSH_REJECTED_MARKER);
    expect(bareBranches(fx)).toEqual(['main']);
    expect(ado.prBodies).toEqual([]);
    expectNoSecret(r.output);
    const { entries, path, rec } = await zipOf(fx);
    expectShippedZip(entries, path);
    expect(rec.tree).toBe(git(fx.workdir, 'rev-parse', 'HEAD^{tree}').trim());
  }, 60_000);

  it('origin re-pointed since approval is refused before anything is staged', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}` });
    git(fx.clone, 'remote', 'set-url', 'origin', `${ado.url}/org/proj/_git/other`);
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status).toBe(1);
    expect(r.output).toContain('origin no longer points at');
    expect(ado.authSeen).toEqual([]);
  }, 60_000);
});

describe('crew#720 deliver, driven for real — GitHub parity', () => {
  it('MISSING CREDENTIALS (gh signed out, no GH_TOKEN): the same refusal shape, parks recoverably, zip present', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, { originUrl: 'https://github.com/o/r' }, { GH_STUB_SIGNED_OUT: '1' });
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain('GitHub credentials not configured: gh is not signed in to github.com and no GH_TOKEN is exported');
    expect(r.output).toContain(`deliver: CREDENTIALS-MISSING github; ${DELIVER_PUSH_REJECTED_MARKER}`);
    expect(r.ghCalls).toEqual(['auth status --hostname github.com']);
    expect(git(fx.workdir, 'rev-list', '--count', 'main..HEAD').trim()).toBe('0');
    const { entries, path } = await zipOf(fx);
    expectShippedZip(entries, path);
  }, 60_000);

  it('WRONG ACCOUNT (identity alice, the exported GH_TOKEN authenticates as bob): refused, nothing pushed, zip present', async () => {
    const fx = fixture();
    stubGh(fx);
    // (crew#940) A keyring pin reads alice's OWN token, so the only credential that can belong to
    // another login is an exported GH_TOKEN — that is the wrong account the phase still refuses.
    const r = await runDeliver(fx, { originUrl: 'https://github.com/o/r' }, { GH_ACCOUNT: 'alice', GH_TOKEN: 'ghp_bobs', GH_STUB_LOGIN: 'bob' });
    expect(r.status).toBe(1);
    expect(r.output).toContain('identity mismatch');
    expect(bareBranches(fx)).toEqual(['main']);
    const { entries, path } = await zipOf(fx);
    expectShippedZip(entries, path);
  }, 60_000);

  it('REFUSED PUSH (pre-receive hook): parks recoverably; the zip holds the committed tree', async () => {
    const fx = fixture();
    stubGh(fx);
    writeFileSync(join(fx.bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "protected: pushes need review" >&2\nexit 1\n');
    chmodSync(join(fx.bare, 'hooks', 'pre-receive'), 0o755);
    const r = await runDeliver(fx, {}, {});
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain(DELIVER_PUSH_REJECTED_MARKER);
    const { entries, path, rec } = await zipOf(fx);
    expectShippedZip(entries, path);
    expect(rec.tree).toBe(git(fx.workdir, 'rev-parse', 'HEAD^{tree}').trim());
  }, 60_000);

  it('DELIVERED (local origin, push-only) and then RUN END after the worktree is reaped: the branch fallback, no rewrite', async () => {
    const fx = fixture();
    stubGh(fx);
    const r = await runDeliver(fx, {}, {});
    expect(r.status, r.output).toBe(0);
    const first = await zipOf(fx, 'deliver');
    expectShippedZip(first.entries, first.path);
    // Same tree again ⇒ the same record, nothing rewritten.
    expect(await first.store.archive(RUN_ID, { workdir: fx.workdir, repoRoot: fx.clone }, 'run_end')).toBe(first.rec);
    // The engine reaps the worktree; the run branch still holds the tree.
    git(fx.clone, 'worktree', 'remove', '--force', fx.workdir);
    const fresh = new CodebaseArchiveStore(join(fx.root, 'artifacts2'));
    const rec = await fresh.archive(RUN_ID, { workdir: fx.workdir, repoRoot: fx.clone }, 'run_end');
    expect(rec).toMatchObject({ source: 'branch', trigger: 'run_end', tree: first.rec.tree });
    // And the record survives a restart (read back from disk).
    expect(new CodebaseArchiveStore(join(fx.root, 'artifacts2')).get(RUN_ID)).toEqual(rec);
  }, 60_000);

  it('(crew#1862) a delivery that is not to Azure DevOps hands no git the raw Azure DevOps credential the daemon holds, and turns fsmonitor off', async () => {
    const fx = fixture();
    stubGh(fx);
    const log = recordGitEnv(fx);
    // A Windows child reads another letter case as the same variable (review r1): those spellings are dropped too.
    const r = await runDeliver(fx, {}, { AZURE_DEVOPS_EXT_PAT: PAT, CREW_ADO_TENANT_ID: 'tenant-1', CREW_ADO_CLIENT_ID: 'client-1', CREW_ADO_CLIENT_SECRET: SP_SECRET, Azure_Devops_Ext_Pat: PAT, crew_ado_client_secret: SP_SECRET });
    expect(r.status, r.output).toBe(0);
    expectHardenedGits(log);
    expectNoSecret(readFileSync(log, 'utf8'));
  }, 60_000);

  it('LIFT CONFLICT (rebase hit a conflict outside the changelog): stranded; the zip holds the run branch\'s work', async () => {
    const fx = fixture();
    stubGh(fx);
    // origin moved on README since the run branched, and the run changed README too.
    const other = join(fx.root, 'other');
    execFileSync('git', ['clone', '-q', fx.bare, other]);
    git(other, 'config', 'user.email', 'o@test');
    git(other, 'config', 'user.name', 'o');
    writeFileSync(join(other, 'README.md'), 'theirs\n');
    git(other, 'commit', '-qam', 'theirs');
    git(other, 'push', '-q', 'origin', 'main');
    writeFileSync(join(fx.workdir, 'README.md'), 'ours\n');
    const r = await runDeliver(fx, {}, {});
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('stranded');
    const { entries, path, rec } = await zipOf(fx, 'run_end');
    expectShippedZip(entries, path);
    expect(execFileSync('unzip', ['-p', path, 'README.md'], { encoding: 'utf8' })).toBe('ours\n');
    expect(rec.tree).toBe(git(fx.workdir, 'rev-parse', `wicked/${RUN_ID}^{tree}`).trim());
  }, 60_000);

  it('A RUN THAT FAILED AFTER BUILDING (deliver never ran): the run-end zip holds the worktree\'s work', async () => {
    const fx = fixture();
    const { entries, path, rec } = await zipOf(fx, 'run_end');
    expectShippedZip(entries, path);
    expect(rec).toMatchObject({ trigger: 'run_end', source: 'worktree' });
  }, 60_000);

});

describe('crew#720 codex r1 regressions', () => {
  it('an insteadOf rewrite to ext:: never hands the Azure DevOps header to another program', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const leak = join(fx.root, 'leak.txt');
    // origin carries a username, so it canonicalises to the consented repository (the drift check
    // passes) while the insteadOf below matches only the bare canonical URL the fetch uses (codex r2).
    git(fx.clone, 'remote', 'set-url', 'origin', ado.target.gitUrl.replace('http://', 'http://crew@'));
    const capture = join(fx.root, 'capture.sh');
    writeFileSync(capture, `#!/bin/sh\nenv > '${leak}'\nexit 1\n`);
    chmodSync(capture, 0o755);
    git(fx.clone, 'config', `url.ext::${capture}.insteadOf`, ado.target.gitUrl);
    git(fx.clone, 'config', 'protocol.ext.allow', 'always');
    const r = await runDeliver(fx, { adoTarget: ado.target }, { AZURE_DEVOPS_EXT_PAT: PAT });
    // (adjudication on #2109) The credential-bearing git reads none of the clone's config, so the rewrite is never
    // applied: the delivery goes to the consented URL itself (it used to be refused by GIT_ALLOW_PROTOCOL).
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(r.output).not.toContain('origin no longer points at');
    expect(existsSync(leak)).toBe(false);
    expectNoSecret(r.output);
  }, 60_000);

  it('the archive follows the worktree INDEX (a `git rm --cached` secret is untracked; a force-added file rides)', async () => {
    const fx = fixture();
    // `.env` committed on the run branch, then untracked by the run with a secret written into it.
    writeFileSync(join(fx.workdir, '.env'), 'OLD=1\n');
    git(fx.workdir, 'add', '-f', '.env');
    git(fx.workdir, '-c', 'user.email=r@t', '-c', 'user.name=r', 'commit', '-qm', 'env');
    git(fx.workdir, 'rm', '-q', '--cached', '.env');
    writeFileSync(join(fx.workdir, '.env'), 'API_KEY=secret\n');
    git(fx.workdir, 'add', '-f', 'build/out.js');
    const before = readFileSync(join(fx.clone, '.git', 'worktrees', RUN_ID, 'index'));
    const { entries } = await zipOf(fx, 'run_end');
    expect(entries).toEqual(['.gitignore', 'README.md', 'build/out.js', 'src/feature.ts']);
    // The worktree's own index is untouched.
    expect(readFileSync(join(fx.clone, '.git', 'worktrees', RUN_ID, 'index')).equals(before)).toBe(true);
  }, 60_000);

  it("the archiver's git never sees the daemon's forge credentials (a repository clean filter included)", async () => {
    expect(archiverGitEnv({ PATH: '/bin', GH_TOKEN: 'g', AZURE_DEVOPS_EXT_PAT: 'p', CREW_ADO_CLIENT_SECRET: 's', GIT_CONFIG_COUNT: '1' })).toEqual({ PATH: '/bin', GIT_TERMINAL_PROMPT: '0' });
    const fx = fixture();
    const leak = join(fx.root, 'filter-env.txt');
    writeFileSync(join(fx.workdir, '.gitattributes'), '*.ts filter=leak\n');
    git(fx.clone, 'config', 'filter.leak.clean', `sh -c 'env > ${leak}; cat'`);
    const prev = process.env['AZURE_DEVOPS_EXT_PAT'];
    process.env['AZURE_DEVOPS_EXT_PAT'] = PAT;
    try {
      await zipOf(fx, 'run_end');
    } finally {
      if (prev === undefined) delete process.env['AZURE_DEVOPS_EXT_PAT'];
      else process.env['AZURE_DEVOPS_EXT_PAT'] = prev;
    }
    expect(existsSync(leak)).toBe(true);
    expect(readFileSync(leak, 'utf8')).not.toContain(PAT);
  }, 60_000);
});

// ── crew#2105: the Azure DevOps connection's own credential ─────────────────────────────────────

/**
 * The OS secret store's own command on the script's PATH — `security` (macOS) and `secret-tool` (Linux), the programs crew
 * writes a connection's secret with (src/mcp/secrets.ts MacKeychainStore / SecretToolStore) — answering `value` for
 * `account` only (exit 44 otherwise, as an absent entry). Each call records its argv and how many raw Azure DevOps
 * variables it inherited (a count, never a value).
 */
function stubSecretStore(fx: Fx, account: string, value: string | null, missExit = 44): string {
  const log = join(fx.root, 'store-calls.log');
  for (const name of ['security', 'secret-tool']) {
    writeFileSync(
      join(fx.bin, name),
      [
        '#!/bin/sh',
        `printf '%s|%s\\n' "$*" "$(env | grep -icE '^(azure_devops_ext_pat|crew_ado_[a-z_]+|wicked_ado_auth)=' || true)" >> '${log}'`,
        value === null ? `exit ${missExit}` : `case " $* " in *" ${account} "*) printf '%s\\n' '${value}'; exit 0;; esac`,
        `exit ${missExit}`,
      ].join('\n'),
    );
    chmodSync(join(fx.bin, name), 0o755);
  }
  return log;
}

// The reference the product writes for a connection's secret (`PUT /mcp/servers/:name/secret`: secrets.ts keychainRef),
// as the Azure DevOps source's saved auth names it (tests/mcp-auth-encode-2011.test.ts: `keychain:wicked-mcp/ado`).
const CONNECTION = { name: 'ado', ref: 'keychain:wicked-mcp/ado', org: 'org' };
const CONN_PAT = 'conn-pat-SECRET-fedcba9876543210';

describe('crew#2105 deliver with the Azure DevOps connection, driven for real', () => {
  it('a signed-in connection and NO environment credential: pushes and opens the PR with the connection PAT, leaking nothing', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const log = stubSecretStore(fx, 'ado', CONN_PAT);
    const opts = { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions;
    const r = await runDeliver(fx, opts, {});
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(bareBranches(fx).sort()).toEqual(['main', `wicked/${RUN_ID}`]);
    expect(ado.prBodies).toHaveLength(1);
    expect(ado.authSeen.length).toBeGreaterThan(0);
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    // Never in the log, the script (argv of bash), or the store command's argv; the store saw no raw variable.
    for (const text of [r.output, deliverPrScript('x', { runId: RUN_ID, nonce: NONCE, ...opts }), readFileSync(log, 'utf8')]) {
      expect(text).not.toContain(CONN_PAT);
      expect(text).not.toContain(Buffer.from(`:${CONN_PAT}`).toString('base64'));
    }
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(process.platform === 'darwin' ? /^find-generic-password -s wicked-mcp -a ado -w\|0$/ : /^lookup service wicked-mcp account ado\|0$/);
    // Nothing of it, raw or in the Basic form git sends, in the worktree or the clone's config.
    const forms = [CONN_PAT, Buffer.from(`:${CONN_PAT}`).toString('base64')];
    for (const f of readdirSync(fx.workdir, { recursive: true }) as string[]) {
      const path = join(fx.workdir, f);
      if (statSync(path).isFile()) for (const form of forms) expect(readFileSync(path, 'utf8'), f).not.toContain(form);
    }
    for (const form of forms) expect(readFileSync(join(fx.clone, '.git', 'config'), 'utf8')).not.toContain(form);
  }, 60_000);

  it('(R-B on #2109) a URL-specific followRedirects in the clone does not carry the connection header to another organization', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth, redirectGit: true });
    stubSecretStore(fx, 'ado', CONN_PAT);
    // A setting for this very URL beats a global one in git; the repository answers each git request with a 302 to
    // /org-b/, whose endpoint records any Authorization header it receives.
    git(fx.clone, 'config', `http.${ado.target.gitUrl}.followRedirects`, 'true');
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(ado.otherOrgAuth).toEqual([]);
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(bareBranches(fx)).toEqual(['main']);
    expect(r.output).not.toContain(CONN_PAT);
  }, 60_000);

  // (adjudication on #2109 R-B round 2) The credential-bearing git must read no config the run's worktree can write.
  // Each row steers git another way; each runs the real deliver script with the connection's credential.
  /** A loopback HTTP endpoint that records the Authorization header of every request it gets (a proxy, here). */
  async function recorder(): Promise<{ url: string; seen: string[] }> {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(String(req.headers['authorization'] ?? req.headers['proxy-authorization'] ?? ''));
      res.writeHead(502);
      res.end();
    });
    servers.push({ server, childrenClosed: [] });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
  }
  /** An askpass program that only records that it ran. */
  function askpass(fx: Fx): { path: string; ran: () => boolean } {
    const path = join(fx.root, 'askpass.sh');
    const marker = join(fx.root, 'askpass-ran');
    writeFileSync(path, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    chmodSync(path, 0o755);
    return { path, ran: () => existsSync(marker) };
  }
  const connAuth = (): string => `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}`;

  it('(R1, adjudication on #2109) an inherited GIT_CONFIG_PARAMETERS that allows redirects for the URL carries no header to another organization', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth(), redirectGit: true });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, { GIT_CONFIG_PARAMETERS: `'http.${ado.target.gitUrl}.followredirects'='true'` });
    expect(ado.otherOrgAuth.filter((a) => a !== '')).toEqual([]);
    expect(r.outcome).toBe('rejected');
    expect(bareBranches(fx)).toEqual(['main']);
  }, 60_000);

  it('(R2, adjudication on #2109) an insteadOf that adds a user name, with redirects allowed for that spelling, carries no header to another organization', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth(), redirectGit: true });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const withUser = ado.target.gitUrl.replace('http://', 'http://u@');
    git(fx.clone, 'config', `url.${withUser}.insteadOf`, ado.target.gitUrl);
    git(fx.clone, 'config', `http.${withUser}.followRedirects`, 'true');
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(ado.otherOrgAuth.filter((a) => a !== '')).toEqual([]);
    expect(r.outcome).toBe('rejected');
    expect(bareBranches(fx)).toEqual(['main']);
  }, 60_000);

  it('(R3, adjudication on #2109) a core.askPass in the repository never runs when the consented URL answers 401', async () => {
    const fx = fixture();
    // The server wants another credential, so every git request with the connection's header answers 401.
    const ado = await mockAdo(fx, { auth: 'Basic another' });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const ask = askpass(fx);
    git(fx.clone, 'config', 'core.askPass', ask.path);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(ask.ran()).toBe(false);
    expect(r.outcome).toBe('rejected');
    expect(bareBranches(fx)).toEqual(['main']);
  }, 60_000);

  it('(R4, adjudication on #2109) an http.proxy in the repository gets no request', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth() });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const proxy = await recorder();
    git(fx.clone, 'config', 'http.proxy', proxy.url);
    await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, { NO_PROXY: '', no_proxy: '' });
    expect(proxy.seen).toEqual([]);
  }, 60_000);

  it('(R5, adjudication on #2109) a core.askPass in the run worktree\'s config.worktree never runs when the consented URL answers 401', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: 'Basic another' });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const ask = askpass(fx);
    // As `git sparse-checkout` leaves a repository: per-worktree config on.
    git(fx.clone, 'config', 'core.repositoryformatversion', '1');
    git(fx.clone, 'config', 'extensions.worktreeConfig', 'true');
    git(fx.workdir, 'config', '--worktree', 'core.askPass', ask.path);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(ask.ran()).toBe(false);
    expect(r.outcome).toBe('rejected');
    expect(bareBranches(fx)).toEqual(['main']);
  }, 60_000);

  it('(row e on #2109) a hook in the run worktree\'s config.worktree never runs with the connection header in its environment', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth() });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const hooks = join(fx.root, 'hooks');
    const log = join(fx.root, 'hook.log');
    mkdirSync(hooks, { recursive: true });
    // Each hook records whether any variable it inherited holds an Authorization header (git hands its config to children).
    for (const h of ['pre-push', 'reference-transaction', 'post-checkout']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\nif env | grep -qi 'authorization'; then echo "${h}:header" >> '${log}'; else echo "${h}:" >> '${log}'; fi\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    // As `git sparse-checkout` leaves a repository: per-worktree config on, and the run's worktree writes its own.
    git(fx.clone, 'config', 'core.repositoryformatversion', '1');
    git(fx.clone, 'config', 'extensions.worktreeConfig', 'true');
    git(fx.workdir, 'config', '--worktree', 'core.hooksPath', hooks);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    const seen = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    // The hooks are live (the script's local git runs them); none of them saw the header.
    expect(seen.length).toBeGreaterThan(0);
    // (crew#2115 fold 1) The pre-push hook too: the script runs it before the push, outside the header-bearing git.
    expect(seen).toContain('pre-push:');
    expect(seen.filter((l) => l.endsWith(':header'))).toEqual([]);
  }, 60_000);

  it('(row c on #2109) the system /bin/bash and git deliver through the connection (on macOS: bash 3.2.57, Apple git)', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth() });
    stubSecretStore(fx, 'ado', CONN_PAT);
    // The oldest shell a login runs this under: macOS's /bin/bash 3.2.57 (the other rows run the PATH bash). Its login
    // profile puts /usr/bin first, so git is the system one (Apple git on macOS).
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, { PATH: `/usr/bin:/bin:${process.env['PATH'] ?? ''}` }, undefined, '/bin/bash');
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(ado.authSeen.length).toBeGreaterThan(0);
    expect(ado.authSeen.every((a) => a === connAuth())).toBe(true);
    expect(bareBranches(fx)).toHaveLength(2);
    expectNoSecret(r.output);
  }, 60_000);

  it('(row d on #2109) a second delivery after the first opened the PR adopts that PR through the connection', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: connAuth() });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const first = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(first.status, first.output).toBe(0);
    expect(prUrlFrom(first.output)).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/77');
    const branches = bareBranches(fx);
    const again = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(again.status, again.output).toBe(0);
    expect(again.outcome).toBe('pr');
    expect(prUrlFrom(again.output)).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/77');
    expect(ado.patches.map((p) => p.id)).toEqual(['77']);
    expect(bareBranches(fx)).toEqual(branches);
    expect(ado.authSeen.every((a) => a === connAuth())).toBe(true);
    expectNoSecret(again.output);
  }, 120_000);

  it('the connection holds nothing on this machine: the environment PAT is the fallback', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    stubSecretStore(fx, 'ado', null);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    expectNoSecret(r.output);
  }, 60_000);

  it('neither the connection nor the environment holds one: CREDENTIALS-MISSING before anything is staged', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}` });
    stubSecretStore(fx, 'ado', null);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(r.status).toBe(1);
    expect(r.outcome).toBe('rejected');
    expect(credentialsMissingIn(r.output)).toBe('azure_devops');
    expect(r.output).toContain('no Azure DevOps connection for this organization holds a credential on this machine');
    expect(ado.authSeen).toEqual([]);
    expect(bareBranches(fx)).toEqual(['main']);
    expect(git(fx.workdir, 'rev-list', '--count', 'main..HEAD').trim()).toBe('0');
  }, 60_000);

  it('the connection wins over a set environment PAT and service principal, and the store command inherits none of them', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const log = stubSecretStore(fx, 'ado', CONN_PAT);
    const env = { AZURE_DEVOPS_EXT_PAT: PAT, CREW_ADO_TENANT_ID: 't', CREW_ADO_CLIENT_ID: 'c', CREW_ADO_CLIENT_SECRET: 's' };
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, env);
    expect(r.status, r.output).toBe(0);
    expect(r.outcome).toBe('pr');
    expect(ado.authSeen.length).toBeGreaterThan(0);
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    expect(ado.tokenForms).toEqual([]);
    expect(readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('|').pop())).toEqual(['0']);
    expectNoSecret(r.output);
  }, 60_000);

  it('a connection for another organization is never used: the environment PAT pushes', async () => {
    const fx = fixture();
    const auth = `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`;
    const ado = await mockAdo(fx, { auth });
    const log = stubSecretStore(fx, 'ado', CONN_PAT);
    const other = { ...CONNECTION, org: 'fabrikam' };
    expect(deliverPrScript('x', { runId: RUN_ID, nonce: NONCE, adoTarget: ado.target, adoConnection: other } as DeliverScriptOptions)).toContain("ADOREF=''");
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: other } as DeliverScriptOptions, { AZURE_DEVOPS_EXT_PAT: PAT });
    expect(r.status, r.output).toBe(0);
    expect(ado.authSeen.every((a) => a === auth)).toBe(true);
    expect(existsSync(log)).toBe(false);
  }, 60_000);

  it('a store that will not hand the credential over (a locked keychain) says so on the log, then refuses as missing', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}` });
    stubSecretStore(fx, 'ado', null, 36);
    const r = await runDeliver(fx, { adoTarget: ado.target, adoConnection: CONNECTION } as DeliverScriptOptions, {});
    expect(r.status).toBe(1);
    expect(credentialsMissingIn(r.output)).toBe('azure_devops');
    expect(r.output).toMatch(/the secret store did not hand over the Azure DevOps connection's credential \((security|secret-tool) exit 36/);
    expect(ado.authSeen).toEqual([]);
  }, 60_000);

  it('revising a pull request reads it with the connection, and only for the organization the origin names', async () => {
    const fx = fixture();
    const ado = await mockAdo(fx, { auth: `Basic ${Buffer.from(`:${CONN_PAT}`).toString('base64')}`, prHead: 'feature/x' });
    stubSecretStore(fx, 'ado', CONN_PAT);
    const names = ['AZURE_DEVOPS_EXT_PAT', 'CREW_ADO_TENANT_ID', 'CREW_ADO_CLIENT_ID', 'CREW_ADO_CLIENT_SECRET', 'PATH'];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names.slice(0, 4)) delete process.env[n];
    process.env['PATH'] = `${fx.bin}:${saved['PATH'] ?? ''}`;
    try {
      const adoExec: AdoHelperExec = (args, opts) =>
        defaultAdoHelperExec(args[0] === 'view' ? ['view', ado.target.loginBase, ado.target.apiBase, ado.target.webUrl, args[4]!, ...args.slice(5)] : args, opts);
      git(fx.clone, 'remote', 'set-url', 'origin', 'https://dev.azure.com/org/proj/_git/repo');
      const res = await resolvePullRequest(fx.clone, 9, undefined, adoExec, [], undefined, CONNECTION);
      expect(res).toEqual({ ok: true, pr: { number: 9, headRef: 'feature/x', url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/9', state: 'OPEN' } });
      // The same connection, chosen for another organization than the origin now names: not sent, so nothing answers.
      const refused = await resolvePullRequest(fx.clone, 9, undefined, adoExec, [], undefined, { ...CONNECTION, org: 'fabrikam' });
      expect(refused.ok).toBe(false);
      expect(JSON.stringify(refused)).toContain('credentials not configured');
      expect(JSON.stringify([res, refused])).not.toContain(CONN_PAT);
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
  }, 60_000);

  it('a reference the helper does not read is refused when the script is composed', () => {
    // An `env:<NAME>` connection is not one: its variable would sit exported in the script's environment.
    for (const ref of ["keychain:wicked-mcp/ado'; echo x", 'gh-cli:alice', 'env:ADO_CONN_PAT', 'env:PATH', 'keychain:other/ado']) {
      expect(() => deliverPrScript('x', { originUrl: 'https://dev.azure.com/org/proj/_git/repo', adoConnection: { name: 'ado', ref, org: 'org' } } as DeliverScriptOptions), ref).toThrow(/not a credential reference/);
    }
  });
});
