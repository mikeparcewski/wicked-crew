// Wave 6 — the governed test-authoring workflow `qe-author-tests` (F-7R2-003/004/005/012/014/015,
// acceptance R4-r2): the ENGINE's built-in preset (X-MIG M10) as crew serves it (X-MIG M11: derived
// from the preset and the phase catalog, no mirror), and the verify step's script — the one the
// engine's preset ships — driven for REAL against temp git repos. The R4-r2 floor is "a produced test
// that fails, or was never run, FAILS the unit", asserted by running the very script the step runs.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CoreAdapter } from '../src/core/adapter.js';
import { DELIVER_PHASE_ID, EVIDENCE_FLOOR_PIN } from '../src/core/deliver.js';
import type { WorkflowDef } from '../src/core/types.js';
import {
  QE_AUTHOR_TESTS_WORKFLOW,
  QE_SKILL,
  QE_VERIFY_MARKER,
  QE_VERIFY_PHASE_ID,
  QE_VERIFY_SUMMARY_MARKER,
  parseQeVerifyOutput,
  qeAuthorPlan,
} from '../src/qe/author-workflow.js';
import { buildTestSet, qeTestsGroupLabel, TestSetIndex, TEST_SET_REGISTERED_ACTION, TEST_SET_ACTOR, type TestSet } from '../src/qe/test-sets.js';
import type { TestSet as WireTestSet } from '../../crew-api-types/index.js';
import type { SessionView } from '../src/core/types.js';
import { removeScratch } from './setup/scratch.js';

/** The PTY line also carries the intent, so each step's inline orientation stays under this. */
const QE_MAX_INLINE_INSTRUCTION_BYTES = 600;

let engineDir: string;
let engine: CoreAdapter;
/** The def crew serves for the engine's preset, read once (the installed wicked-core-ts). */
let def: WorkflowDef;
beforeAll(async () => {
  engineDir = mkdtempSync(join(tmpdir(), 'qe-author-preset-'));
  const home = join(engineDir, 'home');
  mkdirSync(home);
  const global = join(home, 'gitconfig');
  writeFileSync(global, '');
  vi.stubEnv('HOME', home);
  vi.stubEnv('GIT_CONFIG_GLOBAL', global);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const key of Object.keys(process.env)) {
    if (/^GIT_(AUTHOR|COMMITTER)_|^GIT_CONFIG_(COUNT|KEY_.*|VALUE_.*|PARAMETERS)$/.test(key)) vi.stubEnv(key, undefined);
  }
  engine = new CoreAdapter({ dbPath: join(engineDir, 'core.db'), stub: true });
  await engine.loadBuiltinCatalog(() => {});
  const served = engine.getWorkflow(QE_AUTHOR_TESTS_WORKFLOW);
  if (served === null) throw new Error('the engine serves no qe-author-tests preset');
  def = served;
});
afterAll(() => {
  engine.close();
  vi.unstubAllEnvs();
  removeScratch(engineDir);
});
/** The verify step's script, as the engine's preset ships it (`bash -c <script>`). */
const qeVerifyScript = (): string => (phase(QE_VERIFY_PHASE_ID).executor as { cmd: string[] }).cmd[2]!;
const phase = (id: string) => {
  const p = def.phases.find((x) => x.id === id);
  if (!p) throw new Error(`phase ${id} missing`);
  return p;
};

describe('qe-author-tests — the def as data', () => {
  it('is served from the engine\'s preset as an operator-selectable work mode (F-075: the catalog carries a test/QE workflow)', () => {
    expect(engine.listWorkflows().some((w) => w.id === QE_AUTHOR_TESTS_WORKFLOW)).toBe(true);
    expect(def.is_system ?? false).toBe(false);
  });

  it('runs the installed four or five step chain and leaves delivery to the engine', () => {
    const acceptance = def.phases.some((p) => p.id === 'acceptance');
    expect(def.phases.map((p) => p.id)).toEqual(['recon', 'author', QE_VERIFY_PHASE_ID, 'review', ...(acceptance ? ['acceptance'] : [])]);
    expect(def.required_instruments?.includes('qe_acceptance') ?? false).toBe(acceptance);
    if (acceptance) {
      expect(phase('acceptance').depends_on).toEqual([QE_VERIFY_PHASE_ID, 'review']);
      expect(phase('acceptance')).toMatchObject({ kind: 'test', role: 'evaluator', verified_evidence: true });
    }
    expect(phase('recon').depends_on).toEqual([]);
    expect(phase('author').depends_on).toEqual(['recon']);
    expect(phase(QE_VERIFY_PHASE_ID).depends_on).toEqual(['author']);
    expect(phase('review').depends_on).toEqual([QE_VERIFY_PHASE_ID]);
    // The ENGINE appends the deliver phase per run (`deliver: "pr"`); a def-carried one would make
    // `composeDeliverWorkflow` refuse and would put delivery on the def's own terms (F-7R2-004/012).
    expect(def.phases.some((p) => p.id === DELIVER_PHASE_ID)).toBe(false);
  });

  it('is evaluator ≠ creator: author creates (code-writing, floor-pinned), review evaluates (read-only, pinned, escalates a not-pass to a human)', () => {
    const author = phase('author');
    expect(author.role).toBe('creator');
    expect(author.executes_code).toBe(true);
    expect(author.validator_pin).toBe(EVIDENCE_FLOOR_PIN);
    expect(author.kind).toBe('build');
    const review = phase('review');
    expect(review.role).toBe('evaluator');
    expect(review.executes_code).toBe(false);
    expect(review.validator_pin).toBe(EVIDENCE_FLOOR_PIN);
    expect(review.gate).toEqual({ human_confirm_if: 'verdict_not_pass' });
    expect(phase('recon').role).toBe('neutral');
    expect(phase('recon').executes_code).toBe(false);
  });

  it('verify is a deterministic TOOL phase — verified_evidence, floor-pinned, executes_code:false (a Tool unit is never worktree-guarded)', () => {
    const verify = phase(QE_VERIFY_PHASE_ID);
    const cmd = (verify.executor as { type: string; cmd: string[] }).cmd;
    expect(verify.executor?.type).toBe('tool');
    expect(cmd.slice(0, 2)).toEqual(['bash', cmd[1]]);
    expect(cmd[2]).toContain(QE_VERIFY_SUMMARY_MARKER);
    expect(verify.kind).toBe('test');
    expect(verify.role).toBe('neutral');
    expect(verify.verified_evidence).toBe(true);
    expect(verify.validator_pin).toBe(EVIDENCE_FLOOR_PIN);
    expect(verify.executes_code).toBe(false);
    expect(verify.skill_ref).toBeNull();
    expect(verify.gate).toBe('auto');
  });

  it('routes every agent phase through the garden QE skill, naming its action, with a short single-line orientation (the PTY line is 1022 bytes)', () => {
    const actions: Record<string, string> = { recon: 'plan action', author: 'author action', review: 'review action' };
    for (const [id, action] of Object.entries(actions)) {
      const p = phase(id);
      expect(p.skill_ref, `${id} must route through ${QE_SKILL}`).toBe(QE_SKILL);
      const instr = p.instructions ?? '';
      expect(instr).toContain(action);
      expect(instr.includes('\n'), `${id} instruction must be single-line`).toBe(false);
      expect(Buffer.byteLength(instr, 'utf8')).toBeLessThan(QE_MAX_INLINE_INSTRUCTION_BYTES);
    }
    // The author is told — in the skill's own words — that delivery is not its job (F-7R2-012).
    expect(phase('author').instructions).toMatch(/never push/i);
    expect(phase('author').instructions).toMatch(/deliver phase/);
    // …and to RUN what it wrote before claiming it (R4-r2 / F-7R2-015).
    expect(phase('author').instructions).toMatch(/RUN every test/);
  });

  it('review asks for the ONE verdict grammar the engine gate parses (fixall L6-0c ↔ garden 12.37.0): a plain-text VERDICT: PASS|FAIL last line, never a quoted VERDICT line', () => {
    const instr = phase('review').instructions ?? '';
    // the same words as garden's governed-worker / qe review text — the carrier the wave-3 parser
    // (last `^VERDICT[:=]` line wins, token PASS alone passes) is asked for on every surface
    expect(instr).toContain('one plain-text line VERDICT: PASS or VERDICT: FAIL as the last line');
    expect(instr).toContain('findings above it; never quote another VERDICT line');
    // CONDITIONAL / APPROVE / REJECT / SKIP are not verdicts (D-9) — the review prompt names none
    expect(instr).not.toMatch(/CONDITIONAL|APPROVE|REJECT|SKIP|PARTIAL|INCONCLUSIVE/);
    expect(instr).not.toContain('Verdict PASS or FAIL with reasons');
    expect(Buffer.byteLength(instr, 'utf8')).toBeLessThanOrEqual(QE_MAX_INLINE_INSTRUCTION_BYTES);
  });

  it('honours the wicked-core#414 rule as authored: a code-writing agent phase carries a pin or a human gate; a verified_evidence phase carries a pin', () => {
    for (const p of def.phases) {
      const humanGate = typeof p.gate === 'object' && p.gate !== null;
      if (p.executes_code && p.executor?.type !== 'tool') {
        expect(p.validator_pin !== null || humanGate, `${p.id}: executes_code needs a pin or a human gate`).toBe(true);
      }
      if (p.verified_evidence) expect(p.validator_pin, `${p.id}: verified_evidence needs a pin`).not.toBeNull();
    }
  });
});

// ── The verify script, driven for real ─────────────────────────────────────────────────────────

const bashAvailable = spawnSync('bash', ['-c', 'true']).status === 0 && process.platform !== 'win32';
/** Each verify case spawns a login bash + git + the harness shim: generous under a loaded host. */
const VERIFY_TEST_TIMEOUT_MS = 60_000;

/** A repo with a Playwright-SHAPED harness whose runner is a repo-local shim (offline: `npx` is
 *  never reached because `node_modules/.bin/playwright` exists — exactly the repo's-own-harness
 *  path the script prefers). The shim prints `QE-E2E-RAN <file>` and runs the spec with node. */
function harnessRepo(root: string): void {
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(root, 'e2e'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, devDependencies: { '@playwright/test': '1.0.0' } }));
  writeFileSync(join(root, 'playwright.config.mjs'), 'export default {};\n');
  // The shim prints Playwright's own summary line (`N passed (…)`) — the script counts tests from
  // the RUNNER's summary, so a runner that reports nothing reads as not executed (review H-1).
  writeFileSync(
    join(root, 'node_modules', '.bin', 'playwright'),
    ['#!/bin/sh', 'if [ "$1" = "test" ]; then echo "QE-E2E-RAN $2"; node "$2"; rc=$?; [ $rc -eq 0 ] && echo "  1 passed (0.1s)" || echo "  1 failed"; exit $rc; fi', 'echo "shim: unexpected $*" >&2; exit 2'].join('\n'),
  );
  chmodSync(join(root, 'node_modules', '.bin', 'playwright'), 0o755);
  writeFileSync(join(root, 'README.md'), '# fixture\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  // The run branch, as the engine mints it — the produced files below are the run's UNCOMMITTED work.
  git('checkout', '-q', '-b', 'wicked/run-verify');
}

function runVerify(cwd: string, extraEnv?: Record<string, string>): { status: number; out: string } {
  const r = spawnSync('bash', ['-lc', qeVerifyScript()], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: cwd, ...extraEnv },
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe.skipIf(!bashAvailable)('the verify phase RUNS the produced tests under the repository harness (R4-r2)', () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'qe-verify-'));
  }, VERIFY_TEST_TIMEOUT_MS);
  afterAll(() => removeScratch(base));

  it('PASS: a produced e2e spec + PLAN → the spec is EXECUTED by the repo harness (marker in output), counted, and the phase exits 0', () => {
    const root = join(base, 'pass');
    mkdirSync(root);
    harnessRepo(root);
    writeFileSync(join(root, 'e2e', 'launch.spec.mjs'), 'console.log("launch spec ok");\n');
    writeFileSync(join(root, 'tests', 'PLAN-launch.md'), '# plan\n| LC-1 | e2e/launch.spec.mjs | node_modules/.bin/playwright test e2e/launch.spec.mjs | passed |\n');
    const { status, out } = runVerify(root);
    expect(out).toContain('QE-E2E-RAN e2e/launch.spec.mjs'); // the repo harness actually ran the file
    expect(out).toContain(`${QE_VERIFY_MARKER} file=e2e/launch.spec.mjs harness=playwright`);
    expect(out).toMatch(/status=passed/);
    expect(out).toContain(`${QE_VERIFY_SUMMARY_MARKER} produced=1 executed=1 passed=1 failed=0 not_executed=0 plan=tests/PLAN-launch.md`);
    expect(out).toContain('qe-verify: PASS');
    expect(status).toBe(0);
    const report = parseQeVerifyOutput(out);
    expect(report).not.toBeNull();
    expect(report!.files).toEqual([{ path: 'e2e/launch.spec.mjs', harness: 'playwright', cmd: './node_modules/.bin/playwright test e2e/launch.spec.mjs', exit: 0, tests: 1, pkg: '.', status: 'passed' }]);
    expect(report!.plan).toBe('tests/PLAN-launch.md');
  }, VERIFY_TEST_TIMEOUT_MS);

  it('H-1: a pytest-style module in a repo WITHOUT pytest is NOT run as a plain script — "harness not available: pytest", the phase FAILS', () => {
    const root = join(base, 'pyplain');
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'pyproject.toml'), '[project]\nname = "fixture"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
    writeFileSync(join(root, 'README.md'), '# py\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    // The R4-r2 shape: a module whose functions DEFINE assertions — run as `python3 file.py` it
    // defines them and exits 0 with zero assertions executed (the review's reproduction).
    writeFileSync(join(root, 'tests', 'test_math.py'), 'def test_add():\n    assert 1 + 1 == 3\n');
    writeFileSync(join(root, 'tests', 'PLAN-math.md'), '# plan\n');
    // A python3 on PATH that has NO pytest (the host's real python3 may), so the runner lookup fails.
    // The shim rides in a scratch HOME's .bash_profile: the engine runs Tool phases under `bash -l`,
    // and macOS path_helper re-orders a PATH handed in through env (system dirs first).
    const home = join(base, 'pyplain-home');
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, 'python3'),
      ['#!/bin/sh', 'case "$*" in *pytest*) echo "ModuleNotFoundError: No module named pytest" >&2; exit 1;; esac', 'echo "plain python3 ran $*"; exit 0'].join('\n'),
    );
    chmodSync(join(bin, 'python3'), 0o755);
    writeFileSync(join(home, '.bash_profile'), `export PATH="${bin}:$PATH"\n`);
    const r = spawnSync('bash', ['-lc', qeVerifyScript()], { cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home } });
    const out = `${r.stdout}${r.stderr}`;
    expect(out).not.toContain('plain python3 ran'); // NEVER run as a script
    expect(out).toMatch(/file=tests\/test_math\.py harness=pytest pkg=\. .*status=not-executed reason="harness not available: pytest/);
    expect(out).toContain('not_executed=1');
    expect(out).toContain('qe-verify: FAIL');
    expect(r.status).not.toBe(0);
    const report = parseQeVerifyOutput(out)!;
    expect(report.files[0]).toMatchObject({ harness: 'pytest', status: 'not-executed', exit: null, tests: 0 });
    expect(report.files[0]!.reason).toMatch(/harness not available: pytest/);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('M-1: a monorepo declares the harness in the PACKAGE that owns the test — detected per file, runner + full-suite check run from that package dir', () => {
    const root = join(base, 'monorepo');
    mkdirSync(join(root, 'packages', 'app', 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(root, 'packages', 'app', 'tests'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] })); // NO vitest at the root
    writeFileSync(join(root, 'packages', 'app', 'package.json'), JSON.stringify({ name: 'app', private: true, devDependencies: { vitest: '^3.0.0' } }));
    writeFileSync(
      join(root, 'packages', 'app', 'node_modules', '.bin', 'vitest'),
      ['#!/bin/sh', 'echo "QE-VITEST-RAN cwd=$(basename "$PWD") args=$*"', 'echo " Test Files  1 passed (1)"', 'echo "      Tests  2 passed (2)"', 'exit 0'].join('\n'),
    );
    chmodSync(join(root, 'packages', 'app', 'node_modules', '.bin', 'vitest'), 0o755);
    writeFileSync(join(root, 'README.md'), '# mono\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    writeFileSync(join(root, 'packages', 'app', 'tests', 'sum.test.ts'), 'import { it, expect } from "vitest"; it("adds", () => expect(1 + 1).toBe(2));\n');
    writeFileSync(join(root, 'tests', 'PLAN-sum.md'), '# plan\n');
    const { status, out } = runVerify(root);
    // Resolved in the package, run FROM it with a package-relative path.
    expect(out).toContain('QE-VITEST-RAN cwd=app args=run tests/sum.test.ts');
    expect(out).toMatch(/file=packages\/app\/tests\/sum\.test\.ts harness=vitest pkg=packages\/app .*exit=0 tests=2 status=passed/);
    // The repository's own check ran once for (vitest, packages/app).
    expect(out).toMatch(/^QE-VITEST-RAN cwd=app args=run$/m);
    expect(out).toMatch(/QE-VERIFY-CHECK: harness=vitest pkg=packages\/app .*exit=0/);
    expect(out).toContain('produced=1 executed=1 passed=1 failed=0 not_executed=0');
    expect(status).toBe(0);
    expect(parseQeVerifyOutput(out)!.files[0]).toMatchObject({ pkg: 'packages/app', tests: 2 });
  }, VERIFY_TEST_TIMEOUT_MS);

  it('a runner that exits 0 but reports 0 tests is NOT EXECUTED (nothing was collected), and a declared-but-uninstalled harness is "not available" — never npx', () => {
    const root = join(base, 'zero-and-missing');
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'z', private: true, devDependencies: { vitest: '^3.0.0' } }));
    writeFileSync(join(root, 'node_modules', '.bin', 'vitest'), ['#!/bin/sh', 'echo "      Tests  0 passed (0)"', 'exit 0'].join('\n'));
    chmodSync(join(root, 'node_modules', '.bin', 'vitest'), 0o755);
    writeFileSync(join(root, 'README.md'), '# z\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    writeFileSync(join(root, 'tests', 'empty.test.ts'), '// no tests in here\n');
    writeFileSync(join(root, 'tests', 'PLAN-empty.md'), '# plan\n');
    const zero = runVerify(root);
    expect(zero.out).toMatch(/file=tests\/empty\.test\.ts harness=vitest pkg=\. .*exit=0 tests=0 status=not-executed/);
    expect(zero.out).toContain('reported 0 tests');
    expect(zero.status).not.toBe(0);
    // Now the declared runner is not installed: no node_modules/.bin/vitest anywhere → not available, no npx.
    rmSync(join(root, 'node_modules'), { recursive: true, force: true });
    const missing = runVerify(root);
    expect(missing.out).toMatch(/status=not-executed reason="harness not available: vitest/);
    expect(missing.out).toContain('never runs npx');
    expect(missing.out).not.toContain('npx vitest');
    expect(missing.status).not.toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('FAIL: a produced spec that fails under the harness fails the phase — and says which file', () => {
    const root = join(base, 'fail');
    mkdirSync(root);
    harnessRepo(root);
    writeFileSync(join(root, 'e2e', 'broken.spec.mjs'), 'console.log("about to fail"); process.exit(1);\n');
    writeFileSync(join(root, 'tests', 'PLAN-broken.md'), '# plan\n');
    const { status, out } = runVerify(root);
    expect(out).toContain('QE-E2E-RAN e2e/broken.spec.mjs');
    expect(out).toMatch(/file=e2e\/broken\.spec\.mjs harness=playwright .*exit=1 tests=1 status=failed/);
    expect(out).toContain('qe-verify: FAIL — 1 of 1 produced test file(s) failed');
    expect(status).not.toBe(0);
    expect(parseQeVerifyOutput(out)?.failed).toBe(1);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('FAIL: the author produced NO test files (the b86c14c1 shape — prose and a plan, nothing runnable)', () => {
    const root = join(base, 'none');
    mkdirSync(root);
    harnessRepo(root);
    writeFileSync(join(root, 'tests', 'PLAN-empty.md'), '# plan with no tests\n');
    const { status, out } = runVerify(root);
    expect(out).toContain(`${QE_VERIFY_SUMMARY_MARKER} produced=0 executed=0`);
    expect(out).toContain('produced no test files');
    expect(status).not.toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('FAIL: a produced test with no PLAN under tests/ — the plan is part of the deliverable', () => {
    const root = join(base, 'noplan');
    mkdirSync(root);
    harnessRepo(root);
    writeFileSync(join(root, 'e2e', 'ok.spec.mjs'), 'console.log("ok");\n');
    const { status, out } = runVerify(root);
    expect(out).toContain('plan=missing');
    expect(out).toContain('no tests/PLAN-*.md was produced');
    expect(status).not.toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('FAIL: a produced test no recognised harness can run counts as NEVER EXECUTED — a test that never ran proves nothing (F-7R2-015)', () => {
    const root = join(base, 'unknown');
    mkdirSync(join(root, 'tests'), { recursive: true });
    // A repo with NO harness at all: no playwright config, no vitest/jest in package.json, no pytest.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'bare', private: true }));
    writeFileSync(join(root, 'README.md'), '# bare\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    // `.test.js` with neither vitest nor jest in package.json and no Playwright config — nothing claims it.
    writeFileSync(join(root, 'tests', 'orphan.test.js'), 'console.log("nobody runs me");\n');
    writeFileSync(join(root, 'tests', 'PLAN-orphan.md'), '# plan\n');
    const { status, out } = runVerify(root);
    expect(out).toMatch(/file=tests\/orphan\.test\.js harness=unknown .*status=not-executed/);
    expect(out).toContain('not_executed=1');
    expect(out).toContain('were never executed');
    expect(status).not.toBe(0);
    expect(parseQeVerifyOutput(out)?.notExecuted).toBe(1);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('fixtures, factories and the PLAN are produced but not "tests": only conventional test shapes are executed', () => {
    const root = join(base, 'fixture-only');
    mkdirSync(root);
    harnessRepo(root);
    writeFileSync(join(root, 'e2e', 'uxfix_fixture.py'), 'print("a fixture, not a test")\n');
    writeFileSync(join(root, 'tests', 'factories.mjs'), 'export const make = () => 1;\n');
    writeFileSync(join(root, 'e2e', 'flow.spec.mjs'), 'console.log("flow ok");\n');
    writeFileSync(join(root, 'tests', 'PLAN-flow.md'), '# plan\n');
    const { status, out } = runVerify(root);
    expect(out).toContain('produced=1 executed=1 passed=1');
    expect(out).not.toContain('uxfix_fixture.py harness=');
    expect(status).toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('#623: node:test — a produced .test.mjs importing node:test is run with `node --test <file>`; full suite via `npm test`', () => {
    const root = join(base, 'node-test-harness');
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      // `node --test` without a path lets Node discover test files automatically (*.test.{js,mjs,cjs})
      JSON.stringify({ name: 'nodetest-fixture', private: true, scripts: { test: 'node --test' } }),
    );
    writeFileSync(join(root, 'README.md'), '# nodetest\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    // The file imports node:test — the node:test rung fires even without a matching installed binary
    writeFileSync(
      join(root, 'tests', 'math.test.mjs'),
      ["import { test } from 'node:test';", "import assert from 'node:assert/strict';", "test('adds', () => { assert.equal(1 + 1, 2); });"].join('\n') + '\n',
    );
    writeFileSync(join(root, 'tests', 'PLAN-math.md'), '# plan\n');
    const tmpDir = mkdtempSync(join(base, 'nodetest-tmp-'));
    const { status, out } = runVerify(root, { TMPDIR: tmpDir });
    expect(out).toMatch(/file=tests\/math\.test\.mjs harness=node-test/);
    expect(out).toMatch(/cmd="node --test tests\/math\.test\.mjs"/);
    expect(out).toMatch(/exit=0 tests=[1-9][0-9]* status=passed/);
    // Full suite check via npm test (scripts.test = node --test tests/)
    expect(out).toMatch(/QE-VERIFY-CHECK-RUN harness=node-test.*cmd="npm test"/);
    expect(out).toMatch(/QE-VERIFY-CHECK: harness=node-test.*exit=0/);
    expect(out).toContain('produced=1 executed=1 passed=1');
    expect(out).toContain('qe-verify: PASS');
    expect(status).toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('#623: npm-test fallback — no recognised harness but scripts.test exists; produced file named in output counts as passed', () => {
    const root = join(base, 'npm-fallback');
    mkdirSync(join(root, 'tests'), { recursive: true });
    // Custom test script that echoes the file name — no vitest/jest/node:test declared
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'npm-fallback-fixture', private: true, scripts: { test: 'echo "tests/custom.test.js ran"' } }),
    );
    writeFileSync(join(root, 'README.md'), '# fallback\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    // A .test.js that doesn't import any recognised harness
    writeFileSync(join(root, 'tests', 'custom.test.js'), '// custom framework\nconsole.log("custom test ok");\n');
    writeFileSync(join(root, 'tests', 'PLAN-custom.md'), '# plan\n');
    const tmpDir = mkdtempSync(join(base, 'npmfb-tmp-'));
    const { status, out } = runVerify(root, { TMPDIR: tmpDir });
    expect(out).toMatch(/file=tests\/custom\.test\.js harness=npm-test/);
    expect(out).toMatch(/cmd="npm test"/);
    expect(out).toMatch(/tests=1 status=passed/);
    // npm-test skips the repo-level full-suite check (it already ran npm test per file)
    expect(out).toContain('produced=1 executed=1 passed=1');
    expect(out).toContain('qe-verify: PASS');
    expect(status).toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('#624: pre-existing broken test at base → classified pre-existing-on-base → unit still passes (only produced-test failures counted)', () => {
    const root = join(base, 'preexisting-fail');
    mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'preexisting-fixture', private: true, devDependencies: { vitest: '^3.0.0' } }));
    // Vitest shim: per-file run of the NEW produced file exits 0; full suite always exits 1 (broken pre-existing test).
    // The failing run names its failing test the way vitest does (` FAIL  <file> > <title>`): the engine's verify
    // compares failing test identities at head and base (wicked-core#1320), so a failure it cannot name is not
    // shown to be main's.
    writeFileSync(
      join(root, 'node_modules', '.bin', 'vitest'),
      [
        '#!/bin/sh',
        'echo "QE-VITEST-ARGS $*"',
        'if echo "$*" | grep -q "tests/new.test.ts"; then',
        '  echo "      Tests  1 passed (1)"',
        '  exit 0',
        'fi',
        'echo " FAIL  tests/broken.test.ts > broken"',
        'echo "      Tests  0 passed, 1 failed (1)"',
        'exit 1',
      ].join('\n'),
    );
    chmodSync(join(root, 'node_modules', '.bin', 'vitest'), 0o755);
    writeFileSync(join(root, 'README.md'), '# preexisting\n');
    // Commit a broken pre-existing test at base on the main branch
    writeFileSync(join(root, 'tests', 'broken.test.ts'), '// always fails\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'base with broken pre-existing test');
    git('checkout', '-q', '-b', 'wicked/run-verify');
    // The produced NEW test file is untracked — this is what the author wrote
    writeFileSync(join(root, 'tests', 'new.test.ts'), '// new passing test\n');
    writeFileSync(join(root, 'tests', 'PLAN-new.md'), '# plan\n');
    const tmpDir = mkdtempSync(join(base, 'preex-tmp-'));
    // BASE resolves to 'main' branch (the base commit); the base worktree also fails because broken.test.ts is there
    const { status, out } = runVerify(root, { TMPDIR: tmpDir });
    // The produced test passes individually
    expect(out).toMatch(/file=tests\/new\.test\.ts harness=vitest.*status=passed/);
    // The repo-level check fails at HEAD but also at BASE → pre-existing-on-base, CF is NOT incremented
    expect(out).toMatch(/QE-VERIFY-CHECK: harness=vitest.*exit=1.*class=pre-existing-on-base/);
    expect(out).toContain('checks_failed=0');
    expect(out).toContain('qe-verify: PASS');
    expect(status).toBe(0);
    const report = parseQeVerifyOutput(out)!;
    expect(report.checksFailed).toBe(0);
    expect(report.checks[0]).toMatchObject({ exit: 1, class: 'pre-existing-on-base' });
  }, VERIFY_TEST_TIMEOUT_MS);

  /** e2e F30: a node:test repo whose main already has a red test file (2 of 3 tests fail); the run branch adds
   *  tests to THAT file. Returns the root and the base commit the engine records for the run. */
  function redOnMainRepo(name: string, added: string[]): { root: string; runBase: string } {
    const root = join(base, name);
    mkdirSync(join(root, 'test'), { recursive: true });
    mkdirSync(join(root, 'lib'), { recursive: true });
    mkdirSync(join(root, 'tests'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name, private: true, scripts: { test: 'node --test' } }));
    writeFileSync(join(root, 'lib', 'm.js'), 'exports.add = (a, b) => a + b;\nexports.clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);\n');
    const head = "const test = require('node:test'); const assert = require('node:assert'); const m = require('../lib/m.js');";
    const mainTests = [
      "test('add', () => assert.equal(m.add(1, 2), 3));",
      "test('red on main 1', () => assert.equal(m.add(1, 1), 3));",
      "test('red on main 2', () => assert.equal(m.add(2, 2), 5));",
    ];
    writeFileSync(join(root, 'test', 'm.test.js'), [head, ...mainTests].join('\n') + '\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe', env: { ...process.env } });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'main with a red test file');
    const runBase = git('rev-parse', 'HEAD').toString().trim();
    git('checkout', '-q', '-b', 'wicked/run-verify');
    writeFileSync(join(root, 'test', 'm.test.js'), [head, ...mainTests, ...added].join('\n') + '\n');
    writeFileSync(join(root, 'tests', 'PLAN-clamp.md'), '# plan\n');
    return { root, runBase };
  }

  it('#624b (e2e F30): tests ADDED to a file that already fails on main verify — the file is pre-existing-on-base, failed=0 failed_on_base=1, PASS', () => {
    const { root, runBase } = redOnMainRepo('red-on-main-added-pass', [
      "test('clamp low', () => assert.equal(m.clamp(-1, 0, 5), 0));",
      "test('clamp high', () => assert.equal(m.clamp(9, 0, 5), 5));",
    ]);
    const { status, out } = runVerify(root, { TMPDIR: mkdtempSync(join(base, 'f30-pass-tmp-')), WICKED_RUN_BASE: runBase });
    expect(out).toMatch(/QE-VERIFY-BASE ref=run-base commit=/);
    expect(out).toMatch(/file=test\/m\.test\.js harness=node-test .*exit=1 .*status=failed class=pre-existing-on-base/);
    expect(out).toContain('failed=0 not_executed=0 plan=');
    expect(out).toMatch(/QE-VERIFY-SUMMARY: .* failed_on_base=1$/m);
    expect(out).toContain('fail on main too');
    expect(status).toBe(0);
    const report = parseQeVerifyOutput(out)!;
    expect(report.failed).toBe(0);
    expect(report.checksFailed).toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('#624b negative (e2e F30): one more FAILING test in the file that is red on main is the run\'s own failure — FAIL', () => {
    const { root, runBase } = redOnMainRepo('red-on-main-added-fail', [
      "test('clamp low', () => assert.equal(m.clamp(-1, 0, 5), 0));",
      "test('clamp wrong', () => assert.equal(m.clamp(9, 0, 5), 9));",
    ]);
    const { status, out } = runVerify(root, { TMPDIR: mkdtempSync(join(base, 'f30-fail-tmp-')), WICKED_RUN_BASE: runBase });
    expect(out).toMatch(/file=test\/m\.test\.js .*status=failed class=produced-test-failure/);
    expect(out).toContain('failed=1 not_executed=0 plan=');
    expect(out).toMatch(/QE-VERIFY-SUMMARY: .* failed_on_base=0$/m);
    expect(out).toContain('qe-verify: FAIL');
    expect(status).not.toBe(0);
    expect(parseQeVerifyOutput(out)!.failed).toBe(1);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('#624b (e2e F30): with no base recorded by the engine, main\'s failures are not told apart — the file counts, FAIL', () => {
    const { root } = redOnMainRepo('red-on-main-no-base', [
      "test('clamp low', () => assert.equal(m.clamp(-1, 0, 5), 0));",
    ]);
    const { status, out } = runVerify(root, { TMPDIR: mkdtempSync(join(base, 'f30-nobase-tmp-')), WICKED_RUN_BASE: '' });
    expect(out).toContain('no base recorded by the engine');
    expect(out).toContain('failed=1 not_executed=0 plan=');
    expect(status).not.toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);

  it('acceptance criterion 5: mktemp uses ${TMPDIR:-/tmp}/qe-verify.XXXXXX — a fixture-local TMPDIR is honoured', () => {
    const root = join(base, 'tmpdir-check');
    mkdirSync(root);
    harnessRepo(root);
    const tmpDir = mkdtempSync(join(base, 'custom-tmp-'));
    writeFileSync(join(root, 'e2e', 'ok.spec.mjs'), 'console.log("ok");\n');
    writeFileSync(join(root, 'tests', 'PLAN-ok.md'), '# plan\n');
    // The script must create its capture files inside tmpDir (not /var/folders); if it ignored TMPDIR
    // it would fail in a write-denied sandbox — here we verify the run succeeds with the fixture tmpDir.
    const { status, out } = runVerify(root, { TMPDIR: tmpDir });
    expect(out).toContain('qe-verify: PASS');
    expect(status).toBe(0);
  }, VERIFY_TEST_TIMEOUT_MS);
});

describe('parseQeVerifyOutput', () => {
  it('returns null without a summary line (the phase never reached its verdict)', () => {
    expect(parseQeVerifyOutput('QE-VERIFY-BEGIN worktree=/x\nsomething crashed')).toBeNull();
  });
  it('reads files, checks and the summary; a not-executed file has a null exit', () => {
    const out = [
      'QE-VERIFY: file=tests/a.test.ts harness=vitest cmd="node_modules/.bin/vitest run tests/a.test.ts" exit=0 status=passed',
      'QE-VERIFY: file=tests/b.test.js harness=unknown cmd="" exit=- status=not-executed',
      'QE-VERIFY-CHECK: harness=vitest cmd="node_modules/.bin/vitest run" exit=0',
      'QE-VERIFY-CHECK: harness=playwright skipped=full-suite (produced files ran individually)',
      'QE-VERIFY-SUMMARY: produced=2 executed=1 passed=1 failed=0 not_executed=1 plan=tests/PLAN-x.md checks=1 checks_failed=0',
    ].join('\n');
    const r = parseQeVerifyOutput(out)!;
    expect(r.files.map((f) => [f.path, f.status, f.exit])).toEqual([
      ['tests/a.test.ts', 'passed', 0],
      ['tests/b.test.js', 'not-executed', null],
    ]);
    expect(r.checks).toEqual([{ harness: 'vitest', cmd: 'node_modules/.bin/vitest run', exit: 0 }]);
    expect(r).toMatchObject({ produced: 2, executed: 1, passed: 1, failed: 0, notExecuted: 1, plan: 'tests/PLAN-x.md', checksFailed: 0 });
  });
  it.each(['produced-test-failure', 'pre-existing-on-base', 'unclassified', 'invented', 'PASSED', ''])('validates file class=%s', (classification) => {
    const report = parseQeVerifyOutput(`QE-VERIFY: file=tests/a.test.ts harness=vitest exit=1 status=failed class=${classification}
QE-VERIFY-SUMMARY: produced=1 executed=1 passed=0 failed=1`)!;
    if (['produced-test-failure', 'pre-existing-on-base', 'unclassified'].includes(classification)) {
      expect(report.files[0]?.class).toBe(classification);
    } else {
      expect(report.files[0]).not.toHaveProperty('class');
    }
  });
  it('QE-VERIFY-CHECK: class field is parsed when present (produced-test-failure, pre-existing-on-base, unclassified)', () => {
    const out = [
      'QE-VERIFY-CHECK: harness=vitest pkg=. cmd="./node_modules/.bin/vitest run" exit=1 class=pre-existing-on-base',
      'QE-VERIFY-CHECK: harness=jest pkg=packages/b cmd="./node_modules/.bin/jest" exit=1 class=produced-test-failure',
      'QE-VERIFY-CHECK: harness=pytest pkg=. cmd="python3 -m pytest -q" exit=0',
      'QE-VERIFY-SUMMARY: produced=2 executed=2 passed=2 failed=0 not_executed=0 plan=tests/PLAN-x.md checks=3 checks_failed=1',
    ].join('\n');
    const r = parseQeVerifyOutput(out)!;
    expect(r.checks[0]).toMatchObject({ harness: 'vitest', exit: 1, class: 'pre-existing-on-base' });
    expect(r.checks[1]).toMatchObject({ harness: 'jest', exit: 1, class: 'produced-test-failure' });
    expect(r.checks[2]).toMatchObject({ harness: 'pytest', exit: 0 });
    expect(r.checks[2]!.class).toBeUndefined();
  });
});

describe('the intake plan + the registered test set', () => {
  it('qeAuthorPlan lists the def phases with kind/role/executor/skill/gate and the ENGINE deliver phase last (F-7R2-008)', () => {
    const plan = qeAuthorPlan(def, ['claude', 'codex'], true);
    expect(plan.workflow).toBe(QE_AUTHOR_TESTS_WORKFLOW);
    expect(plan.seats).toEqual(['claude', 'codex']);
    expect(plan.phases.map((p) => p.id)).toEqual([...def.phases.map((p) => p.id), 'deliver']);
    expect(plan.phases[1]).toEqual({ id: 'author', kind: 'build', role: 'creator', executor: 'agent', skillRef: QE_SKILL, gate: 'auto', executesCode: true });
    expect(plan.phases[2]).toMatchObject({ executor: 'tool', skillRef: null });
    expect(plan.phases[3]).toMatchObject({ role: 'evaluator', gate: 'human_if_not_pass' });
    expect(plan.phases.at(-1)).toMatchObject({ id: 'deliver', executor: 'tool', engine: true });
    expect(qeAuthorPlan(def, [], false).phases.map((p) => p.id)).not.toContain('deliver');
  });

  const view = (verifyStatus: string): SessionView =>
    ({
      session: { id: 'run-1', workflow_id: QE_AUTHOR_TESTS_WORKFLOW, status: 'completed', repo_ref: 'repo-1' },
      units: [
        { id: 'run-1:recon', ord: 1, status: 'done' },
        { id: 'run-1:author', ord: 2, status: 'done' },
        { id: 'run-1:verify', ord: 3, status: verifyStatus },
        { id: 'run-1:review', ord: 4, status: 'done' },
      ],
    }) as unknown as SessionView;

  it('crew#1393: hydrates an older audit record with failed_on_base absent on both TestSet contracts', () => {
    const older = {
      id: 'testset-run-1', run_id: 'run-1', workflow_id: QE_AUTHOR_TESTS_WORKFLOW,
      registered_at: 5, repo_ref: null, run_status: 'completed', verify_status: 'done',
      verified: true, files: [], produced: 1, executed: 1, passed: 1, failed: 0,
      not_executed: 0, plan: 'tests/PLAN-a.md', harnesses: ['vitest'],
    } satisfies Omit<TestSet, 'failed_on_base'>;
    // These assignments also check backward compatibility at compile time.
    const local: TestSet = older;
    const wire: WireTestSet = older;
    const index = new TestSetIndex();
    index.hydrateFromEntries([{ id: 'audit-old', ts: 5, action: TEST_SET_REGISTERED_ACTION,
      actor: TEST_SET_ACTOR, detail: { testSet: older } }]);
    expect(index.forRun('run-1')).toEqual(local);
    expect(index.list()).toEqual([wire]);
    expect(index.forRun('run-1')).not.toHaveProperty('failed_on_base');
  });

  it('crew#1393: preserves a produced failure on base and keeps the successful verify verdict', () => {
    const report = parseQeVerifyOutput('QE-VERIFY: file=tests/a.test.ts harness=vitest exit=1 tests=1 status=failed class=pre-existing-on-base\nQE-VERIFY-SUMMARY: produced=1 executed=1 passed=0 failed=0 failed_on_base=1 not_executed=0 plan=tests/PLAN-a.md checks_failed=0')!;
    expect(report.files[0]).toMatchObject({ class: 'pre-existing-on-base' });
    expect(report).toMatchObject({ failedOnBase: 1 });
    expect(buildTestSet(view('done'), report, { registeredAt: 5 })).toMatchObject({
      files: [{ path: 'tests/a.test.ts', class: 'pre-existing-on-base', status: 'failed' }], failed_on_base: 1, verified: true,
    });
  });

  it('buildTestSet is verified ONLY for a clean verify verdict; a failed or absent report registers red, never hidden', () => {
    const clean = parseQeVerifyOutput(
      'QE-VERIFY: file=e2e/a.spec.ts harness=playwright cmd="x" exit=0 status=passed\nQE-VERIFY-SUMMARY: produced=1 executed=1 passed=1 failed=0 not_executed=0 plan=tests/PLAN-a.md checks=0 checks_failed=0',
    );
    const ok = buildTestSet(view('done'), clean, { registeredAt: 5, label: 'qe-tests-r', repoName: 'r', deliverUrl: 'https://x/pull/1' });
    expect(ok).toMatchObject({ id: 'testset-run-1', run_id: 'run-1', verified: true, produced: 1, passed: 1, plan: 'tests/PLAN-a.md', harnesses: ['playwright'], deliverUrl: 'https://x/pull/1', label: 'qe-tests-r', repo_name: 'r', verify_status: 'done' });
    const red = parseQeVerifyOutput('QE-VERIFY: file=e2e/a.spec.ts harness=playwright cmd="x" exit=1 status=failed\nQE-VERIFY-SUMMARY: produced=1 executed=1 passed=0 failed=1 not_executed=0 plan=tests/PLAN-a.md checks=0 checks_failed=0');
    expect(buildTestSet(view('rejected'), red, { registeredAt: 5 })).toMatchObject({ verified: false, failed: 1, verify_status: 'rejected' });
    expect(buildTestSet(view('rejected'), null, { registeredAt: 5 })).toMatchObject({ verified: false, produced: 0, plan: null, files: [] });
  });

  it('qeTestsGroupLabel is one group per repo, SAFE_ID-shaped', () => {
    expect(qeTestsGroupLabel('wicked-studio')).toBe('qe-tests-wicked-studio');
    expect(qeTestsGroupLabel('my repo/with spaces')).toBe('qe-tests-my-repo-with-spaces');
    expect(qeTestsGroupLabel(null)).toBe('qe-tests');
  });
});
