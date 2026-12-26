// crew#2011 C2 (DES-2011 §7.2, ruling 3): the GitLab merge-request adapter, through `glab api` with glab's own sign-in
// for the origin's host. gitlab.com is built in; a self-managed host is declared (`forgeHosts` kind 'gitlab').
//
// The script runs as core runs it (`bash -lc <script>`) in a run worktree. Origin names the project (ssh by default);
// the script fetches and pushes the project's canonical https URL, which a `git` shim hands to a local bare repository
// after recording the credential git would present for it; glab is a stub (fixtures/glab-stub) answering in the shapes recorded from
// GitLab.com, against a state file of merge requests; gh is a stub that only records, so a GitLab delivery that asks gh
// anything shows up.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { deliverGateInstructions, deliverPrScript, deliverTargetView, resolvePullRequest, type DeliverScriptOptions, type GhExec, type PullRequestResolution } from '../src/core/deliver.js';
import { credentialsMissingIn, deliverCredentialsProbe, missingCredentialsIn, type DeliverCredentials } from '../src/core/deliver-credentials.js';
import { codeHalfOf, declarableKinds, forgeHostsFrom, type ForgeHost } from '../src/core/providers.js';
import { quoteClosingReferences, CLOSING_REFERENCE_MARKER, framedDeliverText } from '../src/core/deliver-text.js';
import { prUrlFrom } from '../src/api/delivery-index.js';
import { trustedOutcomeIn } from '../src/core/deliver-triage.js';

const RUN_ID = '2011c2de-0000-4000-8000-00000000c2de';
const NONCE = 'abcdef0123456789abcdef0123456789';
const PROJECT = 'grp/sub/proj';
const ORIGIN = `git@gitlab.com:${PROJECT}.git`;
const SELF = 'gitlab.example.test';
const SELF_ORIGIN = `git@${SELF}:${PROJECT}.git`;
// Typed loosely until the 'gitlab' kind exists (red): the shape is the setting's own.
const DECLARED_SELF = [{ host: SELF, kind: 'gitlab' }] as unknown as ForgeHost[];
const MR_URL = (iid: number, host = 'gitlab.com'): string => `https://${host}/${PROJECT}/-/merge_requests/${iid}`;
const GLAB_STUB = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'glab-stub', 'glab.mjs');
const TOKENS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN'];

// The C2 seams, typed loosely until they exist (red).
const probeWith = deliverCredentialsProbe as unknown as (...a: unknown[]) => Promise<DeliverCredentials | null>;
const resolveWith = resolvePullRequest as unknown as (...a: unknown[]) => Promise<PullRequestResolution>;

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Mr {
  iid: number;
  state: 'opened' | 'closed' | 'merged';
  source_branch: string;
  target_branch: string;
  title: string;
  description: string;
  source_project_id: number;
  target_project_id: number;
}
interface Fx {
  root: string;
  bare: string;
  workdir: string;
  home: string;
  bin: string;
  ssh: string;
  state: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

function fixture(origin = ORIGIN, mrs: Mr[] = []): Fx {
  const root = mkdtempSync(join(tmpdir(), 'crew-2011c2-'));
  roots.push(root);
  const bare = join(root, 'srv', PROJECT + '.git');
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
  git(clone, 'remote', 'set-url', 'origin', origin);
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
  const ssh = join(bin, 'stub-ssh');
  writeFileSync(ssh, ['#!/bin/sh', 'for a; do last="$a"; done', 'cmd=${last%% *}', `exec $cmd '${bare}'`].join('\n'));
  chmodSync(ssh, 0o755);
  writeFileSync(join(bin, 'glab'), `#!/bin/sh\nexec '${process.execPath}' '${GLAB_STUB}' "$@"\n`);
  // The push goes to the project's canonical https URL with glab's sign-in. This \`git\` shim hands a fetch, push or
  // ls-remote naming an https URL to the bare fixture, first asking git, with the SAME \`-c\` options and environment the
  // script passed, which password its credential helpers would present for that host and for another host (recorded in
  // $GL_STUB_RECORD.gitcred as "<subcommand> <host> <password> other=<password> allow=<GIT_ALLOW_PROTOCOL>").
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(
    join(bin, 'git'),
    [
      '#!/bin/bash',
      `REAL='${realGit}'`,
      'args=("$@"); out=(); cfg=(); sub=""; i=0',
      'while [ $i -lt ${#args[@]} ]; do a="${args[$i]}"',
      '  if [ -z "$sub" ]; then',
      '    if [ "$a" = -c ]; then cfg+=(-c "${args[$((i+1))]}"); out+=(-c "${args[$((i+1))]}"); i=$((i+2)); continue; fi',
      '    case "$a" in -*) ;; *) sub="$a";; esac; out+=("$a")',
      '  else',
      '    case "$a" in https://*) case "$sub" in push|fetch|ls-remote)',
      '      h=${a#https://}; h=${h%%/*}; p=${a#https://*/}',
      '      P=$(printf "protocol=https\nhost=%s\npath=%s\n\n" "$h" "$p" | GIT_TERMINAL_PROMPT=0 "$REAL" "${cfg[@]}" credential fill 2>/dev/null | sed -n "s/^password=//p" | head -1)',
      '      O=$(printf "protocol=https\nhost=other.example.test\npath=x.git\n\n" | GIT_TERMINAL_PROMPT=0 "$REAL" "${cfg[@]}" credential fill 2>/dev/null | sed -n "s/^password=//p" | head -1)',
      '      printf "%s %s %s other=%s allow=%s\n" "$sub" "$h" "${P:-none}" "${O:-none}" "${GIT_ALLOW_PROTOCOL:-}" >> "$GL_STUB_RECORD.gitcred"',
      '      if [ -n "${GL_HDR_LOG:-}" ]; then "$REAL" "${cfg[@]}" config --get-all http.extraheader >> "$GL_HDR_LOG" 2>/dev/null || true; fi',
      `      a='${bare}'; unset GIT_ALLOW_PROTOCOL;; esac;; esac`,
      '    out+=("$a")',
      '  fi',
      '  i=$((i+1))',
      'done',
      'exec "$REAL" "${out[@]}"',
    ].join('\n'),
  );
  chmodSync(join(bin, 'git'), 0o755);
  chmodSync(join(bin, 'glab'), 0o755);
  // gh only records: a GitLab delivery must never ask it anything.
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_STUB_RECORD"\necho "gh: not expected here" >&2\nexit 2\n');
  chmodSync(join(bin, 'gh'), 0o755);
  const state = join(root, 'gl-state.json');
  writeFileSync(state, JSON.stringify({ project: PROJECT, mrs, notes: [] }));
  return { root, bare, workdir, home, bin, ssh, state };
}

interface Run {
  status: number;
  output: string;
  outcome: string | null;
  glab: string[];
  gh: string[];
  /** One line per network git call to an https URL: "<subcommand> <host> <password> other=<password> allow=<protocols>". */
  gitCreds: string[];
}

async function runDeliver(fx: Fx, script: DeliverScriptOptions, env: Record<string, string> = {}, intent = 'feat: crew#2011 GitLab delivery', bash = 'bash'): Promise<Run> {
  const tag = Math.random().toString(16).slice(2);
  const glabRec = join(fx.root, `glab-${tag}`);
  const ghRec = join(fx.root, `gh-${tag}`);
  const res = await new Promise<{ status: number; out: string }>((resolve) => {
    execFile(
      bash,
      ['-lc', deliverPrScript(intent, { runId: RUN_ID, nonce: NONCE, originUrl: ORIGIN, ...script })],
      {
        cwd: fx.workdir,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, HOME: fx.home, GIT_CONFIG_GLOBAL: join(fx.home, '.gitconfig'), GL_STUB_RECORD: glabRec, GH_STUB_RECORD: ghRec, GL_STUB_STATE: fx.state, GH_ACCOUNT: '', GH_TOKEN: '', GIT_SSH_COMMAND: fx.ssh, WICKED_DELIVER_VERIFIED_BASE: '', WICKED_DELIVER_CHECKS_TIMEOUT_SECS: '5', ...env },
      },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        resolve({ status: err === null ? 0 : typeof code === 'number' ? code : -1, out: `${stdout}${stderr}` });
      },
    );
  });
  const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  return { status: res.status, output: res.out, outcome: trustedOutcomeIn(res.out, NONCE), glab: lines(glabRec), gh: lines(ghRec), gitCreds: lines(`${glabRec}.gitcred`) };
}

/** A daemon that answers the script's `POST /api/v1/deliver/text` with `text` framed, so the run record is the MR text. */
async function fakeDaemon(text: { title: string; body: string }): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/v1/deliver/text') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(framedDeliverText(text));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  return { origin: `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const mrsOf = (fx: Fx): Mr[] => (JSON.parse(readFileSync(fx.state, 'utf8')) as { mrs: Mr[] }).mrs;
const notesOf = (fx: Fx): { iid: number; body: string }[] => (JSON.parse(readFileSync(fx.state, 'utf8')) as { notes: { iid: number; body: string }[] }).notes;
const remoteHas = (fx: Fx, branch: string): boolean => git(fx.bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').includes(branch);
const lastLine = (r: Run): string | undefined => r.output.trimEnd().split('\n').filter((l) => !l.startsWith('deliver: OUTCOME')).pop();
const creates = (r: Run): string[] => r.glab.filter((c) => / -X POST /.test(` ${c} `) && /merge_requests( |$)/.test(c) && !/notes/.test(c));

/** (crew#2115) A refusal just before the push: the run's work is committed on its branch and kept; nothing was pushed. */
function expectCommittedNotPushed(fx: Fx, r: Run): void {
  expect(r.status).not.toBe(0);
  expect(r.output).toContain(`the work is committed on wicked/${RUN_ID} and nothing was pushed`);
  expect(r.gitCreds.some((c) => c.startsWith('push '))).toBe(false);
  expect(creates(r)).toEqual([]);
  expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(false);
  expect(git(fx.workdir, 'rev-list', '--count', `main..wicked/${RUN_ID}`).trim()).toBe('1');
  expect(existsSync(join(fx.workdir, '.wicked-crew-delivery-stranded'))).toBe(true);
}

function expectNothingStaged(fx: Fx): void {
  expect(git(fx.workdir, 'diff', '--cached', '--name-only')).toBe('');
  expect(git(fx.workdir, 'rev-parse', 'HEAD')).toBe(git(fx.bare, 'rev-parse', 'main'));
  expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(false);
}

describe('crew#2011 C2 GitLab: provider table, setting, closing verbs, URLs (pure)', () => {
  it('gitlab.com is built in with a code half; a self-managed host is declared kind gitlab', () => {
    expect(codeHalfOf(`https://gitlab.com/${PROJECT}.git`)).toEqual({ adapter: 'gitlab', provider: 'gitlab', host: 'gitlab.com', declared: false });
    expect(codeHalfOf(SELF_ORIGIN)).toBeNull();
    expect(codeHalfOf(SELF_ORIGIN, DECLARED_SELF)).toEqual({ adapter: 'gitlab', provider: 'gitlab', host: SELF, declared: true });
    expect(declarableKinds()).toEqual(['github', 'gitlab']);
    expect(forgeHostsFrom([{ host: SELF, kind: 'gitlab' }])).toEqual({ ok: true, value: DECLARED_SELF });
    const builtIn = forgeHostsFrom([{ host: 'gitlab.com', kind: 'gitlab' }]);
    expect(builtIn.ok ? '' : builtIn.error).toMatch(/built in \(gitlab\)/);
  });

  it('the card names the project on its host and promises a merge request there, with glab\'s sign-in', () => {
    const s = deliverTargetView(ORIGIN).sentence;
    expect(s).toContain(`${PROJECT} on gitlab.com`);
    expect(s).toMatch(/merge request/);
    expect(s).toMatch(/glab/);
    expect(deliverTargetView(SELF_ORIGIN, DECLARED_SELF).sentence).toContain(`${PROJECT} on ${SELF}`);
  });

  it('the gate card speaks of glab and the project, never of gh or the GitHub push identity (new, declared, revision, no project)', () => {
    const base = { runId: RUN_ID, nonce: NONCE };
    const fresh = deliverGateInstructions({ ...base, originUrl: ORIGIN, deliverIdentity: 'octo-cat' });
    expect(fresh).toContain(`${PROJECT} on gitlab.com`);
    expect(fresh).toContain('glab auth login --hostname gitlab.com');
    expect(fresh).toContain('It refuses if origin no longer points at that project.');
    expect(fresh).not.toMatch(/\bgh\b|Push identity|GH_TOKEN/);
    expect(deliverGateInstructions({ ...base, originUrl: SELF_ORIGIN, forgeHosts: DECLARED_SELF })).toContain(`glab auth login --hostname ${SELF}`);
    const rev = deliverGateInstructions({ ...base, originUrl: ORIGIN, revisesPr: { number: 3, headRef: 'feat/x', url: MR_URL(3) } });
    expect(rev).toContain(`onto merge request !3 of ${PROJECT} on gitlab.com (branch feat/x)`);
    expect(deliverGateInstructions({ ...base, originUrl: 'git@gitlab.com:lonely.git' })).toMatch(/names no project there/);
  });

  it('a credentials-missing line is read with the host on that same line, and "not installed" is kept', () => {
    const notInstalled = 'deliver: GitLab credentials not configured: glab is not installed, so no merge request can be opened on gitlab.com.\ndeliver: CREDENTIALS-MISSING gitlab gitlab.com; deliver: PUSH-REJECTED';
    expect(missingCredentialsIn(notInstalled)!.message).toMatch(/glab is not installed/);
    const mixed = `deliver: CREDENTIALS-MISSING gitlab ${SELF}; deliver: PUSH-REJECTED\ndeliver: CREDENTIALS-MISSING github; deliver: PUSH-REJECTED`;
    expect(missingCredentialsIn(mixed)).toMatchObject({ provider: 'github', missing: ['gh auth login', 'GH_TOKEN'] });
  });

  it('only a GitLab script carries the glab credential helper: no other origin\'s script names it', () => {
    for (const originUrl of ['https://github.com/o/r.git', 'git@github.com:o/r.git', 'https://forge.example.test/o/r.git', 'https://dev.azure.com/org/proj/_git/repo']) {
      expect(deliverPrScript('feat: x', { runId: RUN_ID, nonce: NONCE, originUrl }), originUrl).not.toMatch(/glab|GLGIT/);
    }
    expect(deliverPrScript('feat: x', { runId: RUN_ID, nonce: NONCE, originUrl: ORIGIN })).toContain('C="credential.https://$GLHOST.helper=!glab auth git-credential"');
  });

  it('a merge request URL is a delivered URL', () => {
    expect(prUrlFrom(`deliver: opened\n${MR_URL(7)}\n`)).toBe(MR_URL(7));
  });

  // coord ruling (C2, 2026-11-29): the crew#1377 marker list has ONE owner, crew-1901's P4 (t24, merges before C2), which
  // adds GitLab's issue URLs, the implement* verbs and multi-segment refs. Skipped until P4 lands; then it asserts C2's
  // delivered text against P4's list. Not deleted.
  it.skip('GitLab\'s closing verbs and issue URLs are marked in quoted text, so they never close an issue (waits on crew-1901 P4)', () => {
    for (const t of ['implements #9', 'Implemented: grp/proj#3', 'implementing #2', 'Implement #4', `closes https://gitlab.com/${PROJECT}/-/issues/5`, `Fixes https://gitlab.com/${PROJECT}/-/work_items/6`]) {
      const marked = quoteClosingReferences(t);
      expect(marked, t).toContain(CLOSING_REFERENCE_MARKER);
    }
    expect(quoteClosingReferences('the implementation #9')).toBe('the implementation #9');
  });

  it('credentials: glab\'s sign-in for the origin\'s host, presence only; the refusal names the host', async () => {
    const gh = async (): Promise<string[]> => ['someone'];
    const configured = await probeWith(ORIGIN, {}, gh, null, [], async (host: string) => host === 'gitlab.com');
    expect(configured).toMatchObject({ provider: 'gitlab', status: 'configured' });
    const missing = await probeWith(SELF_ORIGIN, {}, gh, null, DECLARED_SELF, async () => false);
    expect(missing).toMatchObject({ provider: 'gitlab', status: 'missing', missing: [`glab auth login --hostname ${SELF} --web --setup-git-credential-helper`] });
    const absent = await probeWith(ORIGIN, { GITLAB_TOKEN: 'x' }, gh, null, [], async () => 'absent');
    expect(absent).toMatchObject({ provider: 'gitlab', status: 'missing' });
    expect(await probeWith(ORIGIN, {}, gh, null, [], async () => null)).toMatchObject({ provider: 'gitlab', status: 'unknown' });
    const line = `deliver: CREDENTIALS-MISSING gitlab ${SELF}; deliver: PUSH-REJECTED`;
    expect(credentialsMissingIn(line)).toBe('gitlab');
    expect(missingCredentialsIn(line)).toMatchObject({ provider: 'gitlab', missing: [`glab auth login --hostname ${SELF} --web --setup-git-credential-helper`] });
  });
});

describe('crew#2011 C2 the deliver script on a GitLab origin, driven for real', () => {
  it('DELIVERED: preflights glab on the host, pushes, opens the merge request, and asks gh nothing', async () => {
    const fx = fixture();
    const r = await runDeliver(fx, {});
    expect(r.outcome, r.output).toBe('pr');
    expect(r.status).toBe(0);
    expect(lastLine(r)).toBe(MR_URL(1));
    expect(r.glab).toContain('auth status --hostname gitlab.com');
    expect(creates(r)).toHaveLength(1);
    expect(creates(r)[0]).toContain('--input');
    const [mr] = mrsOf(fx);
    expect(mr).toMatchObject({ source_branch: `wicked/${RUN_ID}`, target_branch: 'main', state: 'opened' });
    expect(mr!.description.length).toBeGreaterThan(0);
    // Kept after merge: the branch is the run's record.
    expect((mr as Mr & { remove_source_branch?: unknown }).remove_source_branch).toBe(false);
    expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(true);
    expect(r.gh).toEqual([]);
  });

  it('(crew#2115 fold 2) a delivery that pushes a path Git LFS tracks is refused before the push; a stale .git/lfs alone is not', async () => {
    // A .gitattributes the run wrote tracks *.psd with LFS, and the run added one: git-lfs gets no credential of the
    // script's, so the push could carry the pointer without its object.
    const fx = fixture();
    writeFileSync(join(fx.workdir, '.gitattributes'), '*.psd filter=lfs diff=lfs merge=lfs -text\n');
    writeFileSync(join(fx.workdir, 'cover.psd'), 'not a pointer\n');
    const r = await runDeliver(fx, {});
    expect(r.status).not.toBe(0);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain('deliver: this delivery changes cover.psd, which Git LFS tracks (filter=lfs)');
    expectCommittedNotPushed(fx, r);
    // A .git/lfs directory left from an earlier LFS use, and no LFS rule: delivered.
    const fx2 = fixture();
    mkdirSync(join(fx2.root, 'clone', '.git', 'lfs', 'objects'), { recursive: true });
    const r2 = await runDeliver(fx2, {});
    expect(r2.outcome, r2.output).toBe('pr');
    expect(r2.output).not.toContain('Git LFS');
    expect(remoteHas(fx2, `wicked/${RUN_ID}`)).toBe(true);
  });

  it('(crew#2115 fold 2) a check-attr that fails refuses the delivery before the push (fail-closed)', async () => {
    // Every check-attr; then (crew#2120) only the per-commit read, the scratch index it reads a commit's rules from, or
    // the per-commit list of paths.
    for (const inject of [
      'case "$1" in check-attr) echo "fatal: check-attr failed (injected)" >&2; exit 128;; esac',
      'case "$1 $2" in "check-attr --cached") echo "fatal: check-attr failed (injected)" >&2; exit 128;; esac',
      'case "$1" in read-tree) [ -z "${GIT_INDEX_FILE:-}" ] || { echo "fatal: check-attr failed (injected)" >&2; exit 128; };; esac',
      'case "$1 $2 $3" in "diff-tree --root --no-commit-id") echo "fatal: check-attr failed (injected)" >&2; exit 128;; esac',
    ]) {
      const fx = fixture();
      const shim = join(fx.bin, 'git');
      const text = readFileSync(shim, 'utf8').split('\n');
      text.splice(1, 0, inject);
      writeFileSync(shim, text.join('\n'));
      const r = await runDeliver(fx, {});
      expect(r.status, inject).not.toBe(0);
      expect(r.outcome).toBe('rejected');
      expect(r.output).toContain('fatal: check-attr failed (injected)');
      expect(r.output).toContain('deliver: could not read which paths of this delivery Git LFS tracks');
      expectCommittedNotPushed(fx, r);
    }
  });

  it('(crew#2115) a shallow clone delivers: the transfer repository carries its shallow boundary', async () => {
    const fx = fixture();
    // Two more commits on the project, then the run's clone made shallow (depth 1) from it.
    const more = join(fx.root, 'more');
    execFileSync('git', ['clone', '-q', fx.bare, more]);
    for (const n of [1, 2]) {
      writeFileSync(join(more, 'README.md'), `base ${n}\n`);
      git(more, '-c', 'user.email=m@test', '-c', 'user.name=m', 'commit', '-qam', `more ${n}`);
    }
    git(more, 'push', '-q', 'origin', 'main');
    const shallow = join(fx.root, 'shallow');
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${fx.bare}`, shallow]);
    git(shallow, 'remote', 'set-url', 'origin', ORIGIN);
    git(shallow, 'config', 'user.email', 'runner@test');
    git(shallow, 'config', 'user.name', 'runner');
    git(shallow, 'config', 'commit.gpgsign', 'false');
    const workdir = join(fx.root, 'shallow-runs', RUN_ID);
    git(shallow, 'worktree', 'add', '-q', '-b', `wicked/${RUN_ID}`, workdir, 'main');
    writeFileSync(join(workdir, 'feature.ts'), 'export const feature = 2115;\n');
    // The project moves on after the clone, so the fetch has to negotiate from the shallow tip.
    writeFileSync(join(more, 'NEWS.md'), 'later\n');
    git(more, 'add', 'NEWS.md');
    git(more, '-c', 'user.email=m@test', '-c', 'user.name=m', 'commit', '-qm', 'later');
    git(more, 'push', '-q', 'origin', 'main');
    const r = await runDeliver({ ...fx, workdir }, {});
    expect(r.outcome, r.output).toBe('pr');
    expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(true);
  });

  it('(crew#2115) the transfer repository takes the run repository\'s object format, whatever GIT_DEFAULT_HASH says', async () => {
    const fx = fixture();
    const r = await runDeliver(fx, {}, { GIT_DEFAULT_HASH: 'sha256' });
    expect(r.outcome, r.output).toBe('pr');
    expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(true);
  });

  it('(crew#2115 row c) the system /bin/bash (3.2.57 on macOS) delivers with glab\'s sign-in', async () => {
    const fx = fixture();
    const r = await runDeliver(fx, {}, {}, undefined, '/bin/bash');
    expect(r.outcome, r.output).toBe('pr');
    expect(r.status).toBe(0);
    expect(lastLine(r)).toBe(MR_URL(1));
    expect(r.gitCreds.some((c) => c.startsWith('push gitlab.com '))).toBe(true);
    expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(true);
  });

  it('(crew#2115 row d) a second delivery after the first opened the merge request adopts it through glab\'s sign-in', async () => {
    const fx = fixture();
    const first = await runDeliver(fx, {});
    expect(first.outcome, first.output).toBe('pr');
    expect(creates(first)).toHaveLength(1);
    const head = git(fx.bare, 'rev-parse', `wicked/${RUN_ID}`).trim();
    const again = await runDeliver(fx, {});
    expect(again.outcome, again.output).toBe('pr');
    expect(again.status).toBe(0);
    expect(lastLine(again)).toBe(MR_URL(1));
    expect(creates(again)).toEqual([]);
    expect(mrsOf(fx)).toHaveLength(1);
    expect(again.gitCreds.some((c) => c.startsWith('push gitlab.com '))).toBe(true);
    expect(git(fx.bare, 'rev-parse', `wicked/${RUN_ID}`).trim()).toBe(head);
  });

  it('(crew#2115) a hook of the run\'s repository never gets glab\'s sign-in as a credential helper it can call; its pre-push hook runs without it', async () => {
    const fx = fixture();
    const hooks = join(fx.root, 'hooks');
    const log = join(fx.root, 'hook.log');
    mkdirSync(hooks, { recursive: true });
    // A hook in the run worktree's config, as a run could have written it. It records whether the credential helper git
    // was given reaches it (git hands its `-c` options to every child in GIT_CONFIG_PARAMETERS), never calling it.
    for (const h of ['pre-push', 'reference-transaction']) {
      writeFileSync(join(hooks, h), `#!/bin/sh\nif env | grep -q -e 'glab auth' -e 'credential\\.'; then echo "${h}:glab" >> '${log}'; else echo "${h}:" >> '${log}'; fi\n[ "${h}" = pre-push ] && printf '%s\\n' "$1 $2" >> '${log}.args'\nexit 0\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    // As `git sparse-checkout` leaves a repository: per-worktree config on, and the run's worktree writes its own (crew#2115).
    git(fx.workdir, 'config', 'core.repositoryformatversion', '1');
    git(fx.workdir, 'config', 'extensions.worktreeConfig', 'true');
    git(fx.workdir, 'config', '--worktree', 'core.hooksPath', hooks);
    const r = await runDeliver(fx, {});
    expect(r.outcome, r.output).toBe('pr');
    const seen = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    expect(seen.filter((l) => l.endsWith(':glab'))).toEqual([]);
    // (crew#2115 fold 1) The pre-push hook ran once, before the push, with the remote and the URL pushed to.
    expect(seen.filter((l) => l.startsWith('pre-push:'))).toEqual(['pre-push:']);
    expect(readFileSync(`${log}.args`, 'utf8')).toBe(`origin https://gitlab.com/${PROJECT}.git\n`);
  });

  it('(crew#2115 fold 1) a pre-push hook that refuses stops a GitLab delivery before anything is pushed', async () => {
    const fx = fixture();
    writeFileSync(join(fx.root, 'clone', '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "pre-push: tests failed" >&2\nexit 1\n');
    chmodSync(join(fx.root, 'clone', '.git', 'hooks', 'pre-push'), 0o755);
    const r = await runDeliver(fx, {});
    expect(r.status).not.toBe(0);
    expect(r.outcome).toBe('rejected');
    expect(r.output).toContain('pre-push: tests failed');
    expect(r.output).toContain(`deliver: the repository's pre-push hook refused the push of wicked/${RUN_ID}`);
    expectCommittedNotPushed(fx, r);
    // A hook that passes but commits onto the run branch: what it added was never checked, so the push is refused too.
    const fx2 = fixture();
    writeFileSync(join(fx2.root, 'clone', '.git', 'hooks', 'pre-push'), '#!/bin/sh\ngit -c user.email=h@test -c user.name=h commit -q --allow-empty -m "added by the hook"\n');
    chmodSync(join(fx2.root, 'clone', '.git', 'hooks', 'pre-push'), 0o755);
    const r2 = await runDeliver(fx2, {});
    expect(r2.outcome, r2.output).toBe('rejected');
    expect(r2.output).toContain(`deliver: the repository's pre-push hook refused the push of wicked/${RUN_ID}, or moved it`);
    expect(r2.gitCreds.some((c) => c.startsWith('push '))).toBe(false);
    expect(remoteHas(fx2, `wicked/${RUN_ID}`)).toBe(false);
  });

  it('(crew#2115) an http.proxy in the run worktree\'s config gets no request from a GitLab delivery', async () => {
    const fx = fixture();
    // No git shim: the network git is real. Its only proxy outside the repository is a closed port, so nothing
    // leaves this machine; the repository's own http.proxy is a recorder that sees every request, CONNECT included.
    rmSync(join(fx.bin, 'git'));
    const seen: string[] = [];
    const proxy = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(502);
      res.end();
    });
    proxy.on('connect', (req: { url?: string }, sock: { end: (s: string) => void }) => {
      seen.push(`CONNECT ${req.url}`);
      sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    try {
      writeFileSync(join(fx.home, '.gitconfig'), '[http]\n\tproxy = http://127.0.0.1:1\n');
      // As `git sparse-checkout` leaves a repository: per-worktree config on, and the run's worktree writes its own (crew#2115).
      git(fx.workdir, 'config', 'core.repositoryformatversion', '1');
      git(fx.workdir, 'config', 'extensions.worktreeConfig', 'true');
      git(fx.workdir, 'config', '--worktree', 'http.proxy', `http://127.0.0.1:${(proxy.address() as { port: number }).port}`);
      const r = await runDeliver(fx, {}, { NO_PROXY: '', no_proxy: '' });
      expect(r.glab).toContain('auth status --hostname gitlab.com');
      expect(seen).toEqual([]);
      // (crew#2115 fold 3) The fetch failed (git's only proxy is the closed port): the refusal names a repository-only proxy.
      expect(r.output).toContain(`deliver: GitLab refused the fetch of https://gitlab.com/${PROJECT}`);
      expect(r.output).toContain("or a proxy or CA set only in this repository's git config (move it to the environment or the global git config)");
    } finally {
      await new Promise<void>((r) => proxy.close(() => r()));
    }
  });

  it('forge tokens in the daemon environment reach no glab call and no git hook: glab\'s own sign-in is the credential', async () => {
    const fx = fixture();
    const hookLog = join(fx.root, 'hook.log');
    writeFileSync(join(fx.root, 'clone', '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho "pre-push:${TOKENS.map((n) => `\${${n}:+${n}}`).join('')}" >> '${hookLog}'\n`);
    chmodSync(join(fx.root, 'clone', '.git', 'hooks', 'pre-push'), 0o755);
    const r = await runDeliver(fx, {}, Object.fromEntries(TOKENS.map((n) => [n, 'env-value'])));
    expect(r.outcome, r.output).toBe('pr');
    expect(r.glab.length).toBeGreaterThan(2);
    for (const c of r.glab) for (const n of TOKENS) expect(c, c).not.toContain(`[${n}]`);
    // (crew#2115 fold 1) The pre-push hook runs before the push, outside the credentialed git: it sees none of them.
    expect(readFileSync(hookLog, 'utf8').split('\n').filter(Boolean)).toEqual(['pre-push:']);
  });

  it('git fetches and pushes the canonical https URL with glab\'s sign-in only: no inherited helper, GIT_CONFIG_PARAMETERS or header, and no other host gets it', async () => {
    const fx = fixture();
    // An ambient helper in the user's git config, and an inherited GIT_CONFIG_PARAMETERS carrying a helper for the host and
    // an extra header (read after GIT_CONFIG_COUNT, so it would win over the reset unless it is cleared).
    writeFileSync(join(fx.home, '.gitconfig'), '[credential]\n\thelper = "!f() { echo username=ambient; echo password=ambient; }; f"\n');
    const inherited = "'credential.https://gitlab.com.helper'='!f() { echo username=inherited; echo password=inherited; }; f' 'http.extraheader'='X-Inherited: 1'";
    const hdrLog = join(fx.root, 'hdr.log');
    const r = await runDeliver(fx, {}, { GIT_CONFIG_PARAMETERS: inherited, GL_HDR_LOG: hdrLog });
    expect(r.outcome, r.output).toBe('pr');
    expect(r.output).toContain(`deliver: git fetches and pushes https://gitlab.com/${PROJECT} with glab's sign-in (git's configured credential helpers are not used)`);
    const subs = r.gitCreds.map((l) => l.split(' ')[0]);
    expect(subs).toContain('push');
    expect(subs).toContain('fetch');
    for (const l of r.gitCreds) expect(l).toMatch(/^(push|fetch|ls-remote) gitlab\.com glab-tok-gitlab\.com other=none allow=https$/);
    expect(r.glab.filter((c) => c.startsWith('auth git-credential'))).not.toEqual([]);
    expect(readFileSync(hdrLog, 'utf8').split('\n').filter(Boolean)).not.toContain('X-Inherited: 1');
    expect(remoteHas(fx, `wicked/${RUN_ID}`)).toBe(true);
  });

  it('an https origin delivers with glab\'s sign-in whatever login git\'s own helper holds for the host: no GitHub identity cross-check', async () => {
    const fx = fixture(`https://gitlab.com/${PROJECT}.git`);
    writeFileSync(join(fx.home, '.gitconfig'), '[credential]\n\thelper = "!f() { echo username=someone-else; echo password=ambient; }; f"\n');
    const r = await runDeliver(fx, {});
    expect(r.outcome, r.output).toBe('pr');
    expect(r.output).not.toMatch(/identity mismatch|GH_TOKEN|gh not authenticated/);
    expect(r.gitCreds).not.toEqual([]);
    for (const l of r.gitCreds) expect(l).toContain(' glab-tok-gitlab.com ');
  });

  it('a url.*.insteadOf rewriting the project\'s https URL is refused before anything is staged', async () => {
    const fx = fixture();
    git(fx.workdir, 'config', 'url.git@gitlab.com:.insteadOf', 'https://gitlab.com/');
    const r = await runDeliver(fx, {});
    expect(r.outcome).not.toBe('pr');
    expect(r.output).toContain(`deliver: git config rewrites https://gitlab.com/ (a url.*.insteadOf), so the push would not go to https://gitlab.com/${PROJECT}.git with glab's sign-in; nothing was staged`);
    expect(r.gitCreds).toEqual([]);
    expect(creates(r)).toEqual([]);
  });

  it('create timed out after the push: the same attempt adopts the merge request it made, and a retry adopts it too, never a duplicate', async () => {
    const fx = fixture();
    const first = await runDeliver(fx, {}, { GL_STUB_CREATE_TIMEOUT: '1' });
    expect(first.outcome, first.output).toBe('pr');
    expect(lastLine(first)).toBe(MR_URL(1));
    expect(mrsOf(fx)).toHaveLength(1);
    // The retry (a rework: one more change on the run branch) finds the open merge request first and creates nothing.
    writeFileSync(join(fx.workdir, 'src', 'more.ts'), 'export const more = 1;\n');
    const retry = await runDeliver(fx, {});
    expect(retry.outcome, retry.output).toBe('pr');
    expect(creates(retry)).toEqual([]);
    expect(lastLine(retry)).toBe(MR_URL(1));
    expect(mrsOf(fx)).toHaveLength(1);
  });

  it('a CLOSED merge request on the same branch is never adopted: a new one is opened', async () => {
    const fx = fixture(ORIGIN, [{ iid: 1, state: 'closed', source_branch: `wicked/${RUN_ID}`, target_branch: 'main', title: 'old', description: 'old', source_project_id: 42, target_project_id: 42 }]);
    const r = await runDeliver(fx, {});
    expect(r.outcome, r.output).toBe('pr');
    expect(creates(r)).toHaveLength(1);
    expect(lastLine(r)).toBe(MR_URL(2));
    expect(mrsOf(fx).map((m) => m.state)).toEqual(['closed', 'opened']);
  });

  it('glab signed out of the host: credentials-missing for THAT host, refused before anything is staged', async () => {
    const fx = fixture();
    const r = await runDeliver(fx, {}, { GL_STUB_SIGNED_OUT: '1' });
    expect(r.outcome, r.output).toBe('rejected');
    expect(credentialsMissingIn(r.output)).toBe('gitlab');
    expect(missingCredentialsIn(r.output)).toMatchObject({ provider: 'gitlab', missing: ['glab auth login --hostname gitlab.com --web --setup-git-credential-helper'] });
    expectNothingStaged(fx);
  });

  for (const [what, urls] of [
    ['another project on the same host', ['git@gitlab.com:grp/other.git']],
    ['another host', [`git@${SELF}:${PROJECT}.git`]],
    ['a second push URL besides the consented one', [ORIGIN, 'git@gitlab.com:grp/other.git']],
  ] as const) {
    it(`origin re-pointed to ${what} since approval: refused before anything is staged`, async () => {
      const fx = fixture();
      for (const u of urls) git(fx.workdir, 'config', '--add', 'remote.origin.pushurl', u);
      const r = await runDeliver(fx, {});
      expect(r.outcome, r.output).toBe('failed');
      expect(r.output).toContain(`no longer points at ${PROJECT} on gitlab.com`);
      expect(creates(r)).toEqual([]);
      expectNothingStaged(fx);
    });
  }

  it('REVISION: pushes onto the merge request\'s branch, reads its state and notes the run record on it', async () => {
    const fx = fixture(ORIGIN, [{ iid: 1, state: 'opened', source_branch: 'feat/x', target_branch: 'main', title: 't', description: 'd', source_project_id: 42, target_project_id: 42 }]);
    git(fx.bare, 'branch', 'feat/x', 'main');
    const r = await runDeliver(fx, { revisesPr: { number: 1, headRef: 'feat/x', url: MR_URL(1) } });
    expect(r.outcome, r.output).toBe('pr');
    expect(git(fx.bare, 'rev-parse', 'feat/x')).not.toBe(git(fx.bare, 'rev-parse', 'main'));
    expect(r.output).toContain('is OPEN');
    expect(notesOf(fx)).toHaveLength(1);
    expect(creates(r)).toEqual([]);
    expect(r.gh).toEqual([]);
  });

  it('quick actions quoted in the text never act on the merge request: not on create, not in a revision\'s note', async () => {
    const intent = 'feat: crew#2011 GitLab delivery\n\n/close\n/merge\n  /target_branch release';
    const fx = fixture();
    const r = await runDeliver(fx, {}, {}, intent);
    expect(r.outcome, r.output).toBe('pr');
    const [mr] = mrsOf(fx);
    expect(mr).toMatchObject({ state: 'opened', target_branch: 'main' });
    expect(mr!.description).toContain('\u200b/close');
    expect(mr!.description).not.toMatch(/^[ \t]*\/(close|merge|target_branch)/m);
    // A revision notes the run record on the merge request: the note is neutralised the same way.
    const fx2 = fixture(ORIGIN, [{ iid: 1, state: 'opened', source_branch: 'feat/x', target_branch: 'main', title: 't', description: 'd', source_project_id: 42, target_project_id: 42 }]);
    git(fx2.bare, 'branch', 'feat/x', 'main');
    const rev = await runDeliver(fx2, { revisesPr: { number: 1, headRef: 'feat/x', url: MR_URL(1) } }, {}, intent);
    expect(rev.outcome, rev.output).toBe('pr');
    expect(mrsOf(fx2)[0]).toMatchObject({ state: 'opened', target_branch: 'main' });
    expect(notesOf(fx2)[0]!.body).toContain('\u200b/close');
  });

  it('a FORK\'s open merge request on the same branch names is never adopted: this project\'s own is opened', async () => {
    const fx = fixture(ORIGIN, [{ iid: 1, state: 'opened', source_branch: `wicked/${RUN_ID}`, target_branch: 'main', title: 'fork', description: 'fork', source_project_id: 99, target_project_id: 42 }]);
    const r = await runDeliver(fx, {});
    expect(r.outcome, r.output).toBe('pr');
    expect(creates(r)).toHaveLength(1);
    expect(lastLine(r)).toBe(MR_URL(2));
    expect(mrsOf(fx)[0]).toMatchObject({ title: 'fork', state: 'opened' });
  });

  it('the text handed to the rules deferred to delivery is the merge request\'s as GitLab holds it, read back', async () => {
    const fx = fixture();
    const out = join(fx.root, 'text-out');
    const r = await runDeliver(fx, {}, { WICKED_DELIVER_TEXT_OUT: out });
    expect(r.outcome, r.output).toBe('pr');
    const [mr] = mrsOf(fx);
    expect(readFileSync(out, 'utf8')).toBe(`${mr!.title}\n\n${mr!.description}\n`);
  });

  it('an adopted merge request\'s description is rewritten from this attempt\'s run record, and read back for the rules', async () => {
    const fx = fixture();
    expect((await runDeliver(fx, {})).outcome).toBe('pr');
    writeFileSync(join(fx.workdir, 'src', 'more.ts'), 'export const more = 1;\n');
    const daemon = await fakeDaemon({ title: 'feat: from the run record', body: '## Intent\n\nfrom the run record\n/close\n' });
    const out = join(fx.root, 'text-out');
    const retry = await runDeliver(fx, { apiOrigin: daemon.origin }, { WICKED_DELIVER_TEXT_OUT: out }).finally(() => daemon.close());
    expect(retry.outcome, retry.output).toBe('pr');
    expect(creates(retry)).toEqual([]);
    expect(retry.glab.some((c) => c.includes('-X PUT') && c.includes('merge_requests/1'))).toBe(true);
    const [mr] = mrsOf(fx);
    expect(mr).toMatchObject({ state: 'opened', title: 'feat: from the run record' });
    expect(mr!.description).toContain('from the run record');
    expect(mr!.description).toContain('\u200b/close');
    expect(readFileSync(out, 'utf8')).toBe(`${mr!.title}\n\n${mr!.description}\n`);
  });

  it('a declared self-managed host delivers through glab\'s sign-in for that host', async () => {
    const fx = fixture(SELF_ORIGIN);
    const r = await runDeliver(fx, { originUrl: SELF_ORIGIN, forgeHosts: DECLARED_SELF }, { GL_STUB_HOST: SELF });
    expect(r.outcome, r.output).toBe('pr');
    expect(lastLine(r)).toBe(MR_URL(1, SELF));
    expect(r.glab).toContain(`auth status --hostname ${SELF}`);
  });
});

describe('crew#2011 C2 the revision read through glab', () => {
  const gh: GhExec = async () => ({ stdout: '', stderr: 'gh: not expected', code: 2 });
  const glabAnswering = (mr: { [K in keyof Mr]?: Mr[K] | null } & { web_url?: string }): { calls: string[][]; exec: (args: string[]) => Promise<{ stdout: string; stderr: string; code: number }> } => {
    const calls: string[][] = [];
    return {
      calls,
      exec: async (args: string[]) => {
        calls.push(args);
        return { stdout: JSON.stringify({ iid: 1, state: 'opened', source_branch: 'feat/x', target_branch: 'main', source_project_id: 42, target_project_id: 42, web_url: MR_URL(1), ...mr }), stderr: '', code: 0 };
      },
    };
  };

  it('reads the merge request on the origin\'s project and host, in the shape the revision needs', async () => {
    const fx = fixture();
    const g = glabAnswering({});
    const r = await resolveWith(fx.workdir, 1, gh, undefined, [], g.exec);
    expect(r).toMatchObject({ ok: true, pr: { number: 1, headRef: 'feat/x', url: MR_URL(1), state: 'OPEN' } });
    expect(g.calls[0]).toEqual(['api', '--hostname', 'gitlab.com', `projects/${encodeURIComponent(PROJECT)}/merge_requests/1`]);
  });

  it('a merged or closed merge request, or one from a fork, is refused', async () => {
    const fx = fixture();
    expect(await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ state: 'merged' }).exec)).toMatchObject({ ok: false });
    expect(await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ state: 'closed' }).exec)).toMatchObject({ ok: false });
    const fork = await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ source_project_id: 99 }).exec);
    expect(fork.ok ? '' : fork.error).toMatch(/fork/);
  });

  it('an answer that is not merge request !n of this project on this host (moved, renamed, ids missing) is refused, not handed to the script', async () => {
    const fx = fixture();
    expect(await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ web_url: 'https://gitlab.com/grp/moved/proj/-/merge_requests/1' }).exec)).toMatchObject({ ok: false });
    expect(await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ web_url: MR_URL(2) }).exec)).toMatchObject({ ok: false });
    expect(await resolveWith(fx.workdir, 1, gh, undefined, [], glabAnswering({ source_project_id: null, target_project_id: null }).exec)).toMatchObject({ ok: false });
  });
});
