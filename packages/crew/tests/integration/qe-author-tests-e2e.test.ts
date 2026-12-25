// Wave 6 END TO END — the governed test-authoring journey through the daemon's own surfaces, nothing
// stubbed but the LLM (stub engine), the coding agent's hands (a deterministic Tool stand-in that
// writes the produced files — the deliver-e2e premise) and GitHub (a LOCAL bare origin + a stub `gh`):
//
//   1. GREEN: a fixture repo with a Playwright-SHAPED harness (a repo-local `node_modules/.bin/
//      playwright` shim standing in for `@playwright/test`, offline). The author stand-in writes
//      `e2e/launch.spec.mjs` + `tests/PLAN-launch.md`; the SHIPPED verify phase then RUNS the produced
//      e2e under the repository's harness (the shim prints `QE-E2E-RAN <file>` — the marker in the
//      unit's transcript), the review (stub evaluator) passes, and the ENGINE's deliver phase — never
//      a worker — pushes the run branch to the local origin and "opens" the PR through the stub gh;
//      the run wire reads `delivery: 'delivered'`; `GET /campaigns` carries the registered test set
//      (`verified: true`, the file, the harness, the plan, the PR URL); `GET /runs/:id/diff` still
//      answers after completion (`source` worktree or branch — the files view never goes dark).
//   2. RED (R4-r2's floor): the same flow with a produced spec that FAILS under the harness — the
//      verify unit fails the run, the deliver phase never runs (no branch on origin, `delivery:
//      'none'`), and the test set is registered `verified: false, failed: 1` (shown red, not hidden).
//   3. SHIPPED DEF via `POST /testing/author`: the stub agents write nothing, so the author's evidence
//      floor denies the run before any PR could exist — a run that produced no tests cannot deliver.
//
// NEVER touches GitHub or the operator's HOME (redirected to scratch; stub `gh` first on PATH via the
// scratch .bash_profile — the engine's tool spawns are `bash -lc`); the audit trail and the workflow
// overlay dir are redirected by the suite-wide setup; every push targets a file-backed bare repo.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Before any import evaluates: crew's skills/engine-env.ts captures the BOOT value of
// WICKED_SKILLS_SNAPSHOT at module load and restores it when the suite's plugin source is absent, so
// an operator's published snapshot would reach this stub rig even if beforeAll unset it (codex on the
// hermeticity fix). Restored in afterAll through savedEnv.
const hoistedEnv = vi.hoisted(() => {
  const saved = process.env['WICKED_SKILLS_SNAPSHOT'];
  delete process.env['WICKED_SKILLS_SNAPSHOT'];
  return { WICKED_SKILLS_SNAPSHOT: saved };
});
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreAdapter } from '../../src/core/adapter.js';
import { registerDef } from '../support/register-def.js';
import { createServer } from '../../src/api/server.js';
import { EVIDENCE_FLOOR_PIN } from '../../src/core/deliver.js';
import type { PhaseDef, WorkflowDef } from '../../src/core/types.js';
import {
  QE_AUTHOR_TESTS_WORKFLOW,
  QE_VERIFY_PHASE_ID,
  QE_VERIFY_SUMMARY_MARKER,
} from '../../src/qe/author-workflow.js';
import { TestSetIndex, registerTestSetForRun, type TestSet } from '../../src/qe/test-sets.js';
import { AuditLog } from '../../src/api/audit.js';
import type { SessionView } from '../../src/core/types.js';
import { removeScratch } from '../setup/scratch.js';
import { baseSkillOff } from '../setup/base-skill-off.js';
import { createRequire } from 'node:module';
import { deliveryCannotCome, optInWhenFloorCannotArm } from '../support/nested-floor.js';
import { cancelBooked, reapSettled } from '../support/cancel-reap.js';

/**
 * Is the installed `wicked-core-ts` at least `maj.min.pat`? A tests-only twin of the adapter's
 * private `addonAtLeast` (same numeric MAJOR.MINOR.PATCH prefix rule; unparseable ⇒ false), so the
 * L1 mirror expectations below key on the engine actually under test — crew CI builds the addon from
 * core main, a local run uses the published pin — without exporting a src symbol for a test.
 */
function coreTsAtLeast(maj: number, min: number, pat: number): boolean {
  try {
    const pkg = createRequire(import.meta.url)('wicked-core-ts/package.json') as { version?: string };
    const m = /^(\d+)\.(\d+)\.(\d+)/.exec(pkg.version ?? '');
    if (!m) return false;
    const got = [Number(m[1]), Number(m[2]), Number(m[3])];
    const want = [maj, min, pat];
    for (let i = 0; i < 3; i += 1) {
      if (got[i]! > want[i]!) return true;
      if (got[i]! < want[i]!) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SEATS = JSON.stringify([
  { key: 'alpha', display_name: 'Alpha', binary: 'alpha', headless_invocation: 'alpha {PROMPT}' },
]);

/**
 * The seats the SHIPPED DEF case launches with (wicked-crew#653).
 *
 * `POST /testing/author` falls back to the daemon's PRODUCTION roster when the body names none
 * (`src/api/testing.ts:700-701`) — and this suite redirects `HOME` to a credential-free scratch dir,
 * so every seat reads `auth: 'signed_out'` ⇒ `council_eligible: false`, which
 * `core/engine-roster.ts:84-90` translates into the engine's `health: {usable: false}` and
 * `distribute.rs::launcher_benched` benches as source `launcher`. Benched down to one eligible seat,
 * the `review` unit's evaluator can no longer be distinct from its creator, so wicked-core refuses
 * the WHOLE run at the `dead_seat` gate (`distribute.rs:649` since core#560, parked by
 * `actor.rs::park_at_dead_seat_gate`) before `author` ever runs. That is a seat-health refusal — NOT
 * one of the three rungs this case exists to pin — so the case would stop testing its own subject.
 *
 * Declaring TWO eligible seats keeps evaluator≠creator satisfiable, so the run reaches the author
 * floor for real instead of riding the `creator_seat` fallback a single seat would fall back to.
 *
 * The keys must be REAL registry keys: unlike `POST /runs` (`api/routes.ts:1526` takes `clisJson`
 * verbatim), `POST /testing/author` validates them against the live roster (`api/testing.ts:638` →
 * `validateClisJson`) and answers 400 for a name the registry does not carry — which is why this is
 * derived from `CoreAdapter.roster()` rather than reusing `SEATS`' synthetic `alpha`. No standing
 * fields ride along: a seat carrying no `council_eligible` is given no engine `health` at all, and a
 * seat with no health is eligible (`engine-roster.ts:84-91`) — the shape `SEATS` already uses.
 */
let authorSeats: string;

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/**
 * The shipped def with the AUTHOR phase's hands replaced by a deterministic Tool that writes the
 * produced files (`spec` is the spec body; the PLAN always rides along) — everything else (recon,
 * the SHIPPED verify script, review, explicit acceptance and the engine-appended deliver phase) is the real thing.
 * `role: 'neutral'` on the stand-in keeps the engine's creator-floor machinery out of a Tool unit
 * (the deliver-e2e idiom); `executes_code: true` keeps it a CODE-WORK def so the crew#393 default
 * delivers it. The evidence-floor pin stays: the floor re-derives that the tree changed.
 */
function standInDef(id: string, spec: string): WorkflowDef {
  const write = [
    'set -euo pipefail',
    'mkdir -p e2e tests',
    `cat > e2e/launch.spec.mjs <<'QE_E2E_SPEC'\n${spec}\nQE_E2E_SPEC`,
    "cat > tests/PLAN-launch.md <<'QE_E2E_PLAN'\n# PLAN — launch\n\n| id | file | command | result |\n|---|---|---|---|\n| LC-1 | e2e/launch.spec.mjs | node_modules/.bin/playwright test e2e/launch.spec.mjs | see verify |\nQE_E2E_PLAN",
    'echo "author stand-in: wrote e2e/launch.spec.mjs + tests/PLAN-launch.md"',
  ].join('\n');
  // `skill_ref` is stripped from EVERY phase of the stand-in: the stub engine has no skills root
  // (no `WICKED_SKILLS_SNAPSHOT`; an installed wicked-garden plugin is not a contained tree and is
  // refused as the fallback), and a run that names a skill is refused at dispatch — before verify
  // could ever run. Skill routing (recon/author/review through `wicked-garden-qe`) is pinned on the
  // SHIPPED def by tests/qe-author-workflow.test.ts; this e2e is about verify → review → deliver.
  // The REVIEW stand-in keeps the evaluator AGENT (a stub seat, council-routed, evaluator ≠ creator)
  // but drops its judge pin: the pinned floor convenes the layer-2 agent judge, and the stub engine
  // cannot render a `PASS`/`REJECT` verdict — the gate fails closed, `human_confirm_if` escalates to a
  // human, and an approve RE-RUNS the unit into the same escalation (the engine's designed semantics),
  // so a pinned review can never pass under the stub. The SHIPPED def keeps its pin (asserted in
  // tests/qe-author-workflow.test.ts); the verdict's content is an LLM matter no stub can produce.
  const phases: PhaseDef[] = shippedQeDef().phases.map((p) => {
    if (p.id === 'author') {
      return {
        ...p,
        executor: { type: 'tool', cmd: ['bash', '-lc', write] },
        role: 'neutral',
        skill_ref: null,
        validator_pin: EVIDENCE_FLOOR_PIN,
      };
    }
    // An offline seat cannot create the multi-artifact evidence that a real acceptance judge
    // requires. Give this fixture an independent executable acceptance check over its actual
    // requested plan row and spec. The shipped acceptance evaluator and pin stay intact.
    if (p.id === 'acceptance') {
      const check = [
        'set -euo pipefail',
        'test -s e2e/launch.spec.mjs',
        'grep -Fq "| LC-1 | e2e/launch.spec.mjs | node_modules/.bin/playwright test e2e/launch.spec.mjs |" tests/PLAN-launch.md',
        'node_modules/.bin/playwright test e2e/launch.spec.mjs',
        'echo "QE-E2E-ACCEPTED LC-1"',
      ].join('\n');
      return {
        ...p,
        executor: { type: 'tool', cmd: ['bash', '-lc', check] },
        role: 'neutral',
        skill_ref: null,
        validator_pin: EVIDENCE_FLOOR_PIN,
      };
    }
    if (p.id === 'review') return { ...p, skill_ref: null, validator_pin: null };
    return { ...p, skill_ref: null };
  });
  // `instructions` ride only on agent phases; a Tool phase carries none.
  const withoutInstructions = (p: PhaseDef): PhaseDef =>
    Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'instructions')) as unknown as PhaseDef;
  return { id, phases: phases.map((p) => (p.id === 'author' || p.id === 'acceptance' ? withoutInstructions(p) : p)) };
}

let app: Awaited<ReturnType<typeof createServer>>;
let adapter: CoreAdapter;
/** The def crew serves for the engine's `qe-author-tests` preset (X-MIG M11: derived at boot). */
const shippedQeDef = (): WorkflowDef => {
  const def = adapter.getWorkflow(QE_AUTHOR_TESTS_WORKFLOW);
  if (def === null) throw new Error('the engine serves no qe-author-tests preset');
  return def;
};
let dir: string;
let origin: string;
let clone: string;
let baseUrl: string;
let repoId: string;
let restoreFloorOptIn: () => void = () => undefined;
const savedEnv: Record<string, string | undefined> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
}

function originBranches(): string[] {
  return git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').map((s) => s.trim()).filter(Boolean);
}

async function getJson(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function postJson(path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

type Unit = { id: string; ord: number; status: string; denial_reason?: string | null; tool_cmd?: string[] | null };
function runOf(body: Record<string, unknown>): { session: Record<string, unknown>; units: Unit[] } {
  return body['run'] as { session: Record<string, unknown>; units: Unit[] };
}

/** Linux CI: keep scratch out of the temp dir the engine's validator sandbox masks (deliver-e2e). */
function scratchBase(): string {
  const runnerTemp = process.env['RUNNER_TEMP'];
  return process.platform === 'linux' && runnerTemp !== undefined && runnerTemp !== '' ? runnerTemp : tmpdir();
}

/** A wait whose `read` may also say the thing waited for can no longer come (`DECIDED`): it stops then. */
const DECIDED = Symbol('decided');

async function waitFor<T>(read: () => Promise<T | null | typeof DECIDED>, label: string, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await read();
    if (v === DECIDED) throw new Error(`the run decided without it, waiting for: ${label}`);
    if (v !== null) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out (${ms}ms) waiting for: ${label}`);
}

async function waitForRun(
  runId: string,
  pred: (s: Record<string, unknown>) => boolean,
  label: string,
  ms = 120_000,
  // crew#1191: waiting for a DELIVERY stops as soon as the run parks at a gate (a deliver refusal) —
  // the bound is a backstop, never the way a refusal is found out.
  opts: { untilDeliveryCannotCome?: boolean } = {},
) {
  return waitFor(async () => {
    const { body } = await getJson(`/api/v1/runs/${runId}`);
    const run = runOf(body);
    if (pred(run.session)) return run;
    if (opts.untilDeliveryCannotCome === true && deliveryCannotCome(run.session)) return DECIDED;
    return null;
  }, label, ms).catch(async (err: unknown) => {
    const { body } = await getJson(`/api/v1/runs/${runId}`);
    const run = runOf(body);
    const rejected = run.units.filter((u) => u.status === 'rejected').map((u) => `${u.id}: ${String(u.denial_reason ?? '').slice(0, 400)}`);
    throw new Error(`${err instanceof Error ? err.message : String(err)} — status=${String(run.session['status'])} delivery=${String(run.session['delivery'])}; rejected: ${rejected.join(' | ')}`);
  });
}

async function unitOutput(runId: string, ord: number): Promise<string> {
  const { status, body } = await getJson(`/api/v1/runs/${runId}/units/${ord}/output`);
  if (status !== 200) return '';
  return String(body['output'] ?? '');
}

beforeAll(async () => {
  dir = mkdtempSync(join(scratchBase(), 'crew-qe-author-e2e-'));

  // ── Scratch HOME every tool spawn inherits: stub `gh` first on PATH ──
  const home = join(dir, 'home');
  const bin = join(dir, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(home, '.bash_profile'), `export PATH="${bin}:$PATH"\n`);
  for (const rel of ['.aws', '.ssh', '.gnupg', '.claude', join('.config', 'wicked-council'), join('.config', 'gh')]) {
    mkdirSync(join(home, rel), { recursive: true });
  }
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/bin/sh',
      'case "$1" in',
      // (crew#1623) the PR-checks watch: the base branch's rules and the PR's checks, none required.
      '  api) case "$2" in repos/*/rules/branches/*) echo "[]";; repos/*/branches/*) echo "{}";; *) echo "tester";; esac;;',
      '  auth) echo "gh: switched account";;',
      '  pr) case "$2" in checks) echo "[]";; view) echo main;; *) echo "${GH_STUB_OUT:-https://github.com/o/r/pull/7}";; esac;;',
      '  *) echo "gh: unexpected $*" >&2; exit 2;;',
      'esac',
      'exit 0',
    ].join('\n'),
  );
  chmodSync(join(bin, 'gh'), 0o755);
  // The engine finds skills through CLAUDE_CONFIG_DIR before HOME (wicked-core skills_snapshot
  // `resolve_ladder`), so the scratch HOME alone leaves an operator's live wicked-garden plugin cache
  // in reach: the run then takes the PA-scoped path this stub rig cannot seat, and SHIPPED DEF failed
  // locally while passing in CI, where no cache exists. The config dir is the scratch one too, and a
  // published snapshot is never inherited.
  for (const [k, v] of Object.entries({
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    GH_ACCOUNT: '',
    WICKED_CREW_AUDIT_LOG: join(dir, 'audit.log'),
  })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  savedEnv['WICKED_SKILLS_SNAPSHOT'] = hoistedEnv.WICKED_SKILLS_SNAPSHOT;

  // ── The fixture repo: a Playwright-SHAPED harness whose runner is a committed, repo-local shim ──
  origin = join(dir, 'origin.git');
  const seed = join(dir, 'seed');
  clone = join(dir, 'workspace');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-b', 'main', seed]);
  git(seed, 'config', 'user.email', 'seed@test');
  git(seed, 'config', 'user.name', 'seed');
  mkdirSync(join(seed, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(seed, 'README.md'), '# qe-author e2e fixture\n');
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'qe-fixture', private: true, devDependencies: { '@playwright/test': '1.0.0' } }, null, 2));
  writeFileSync(join(seed, 'playwright.config.mjs'), 'export default { testDir: "e2e" };\n');
  writeFileSync(
    join(seed, 'node_modules', '.bin', 'playwright'),
    ['#!/bin/sh', '# repo-local runner shim: "playwright test <spec>" → run the spec with node', 'if [ "$1" = "test" ]; then echo "QE-E2E-RAN $2"; node "$2"; rc=$?; if [ $rc -eq 0 ]; then echo "  1 passed (0.1s)"; else echo "  1 failed"; fi; exit $rc; fi', 'echo "shim: unexpected $*" >&2; exit 2'].join('\n'),
  );
  chmodSync(join(seed, 'node_modules', '.bin', 'playwright'), 0o755);
  git(seed, 'add', '-A', '-f');
  git(seed, 'commit', '-qm', 'base: fixture with a Playwright-shaped harness');
  git(seed, 'remote', 'add', 'origin', origin);
  git(seed, 'push', '-q', '-u', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, clone]);
  git(clone, 'config', 'user.email', 'runner@test');
  git(clone, 'config', 'user.name', 'runner');
  git(clone, 'config', 'commit.gpgsign', 'false');

  // ── The daemon in-process over the STUB engine, real HTTP surface ──
  adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
  baseSkillOff(); // run mechanics, not grounding — no published generation here (see tests/setup/base-skill-off.ts)
  // crew#1191: inside the repo-checks floor (macOS sandbox-exec) the deliver re-verify cannot arm a
  // nested boundary; take the engine's disclosed opt-in there, and only there (tests/support/nested-floor.ts).
  restoreFloorOptIn = (await optInWhenFloorCannotArm(adapter)).restore;
  app = await createServer(adapter);
  await app.listen({ port: 0, host: '127.0.0.1' });
  // The premise every case states ("this rig has no skills root"), checked after the daemon booted
  // (boot may re-apply a snapshot): no published snapshot, and the config dir the engine reads first
  // is the scratch one.
  expect(process.env['WICKED_SKILLS_SNAPSHOT']).toBeUndefined();
  expect(process.env['CLAUDE_CONFIG_DIR']).toBe(join(home, '.claude'));
  const addr = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const repo = await adapter.registerRepo('qe-author-e2e-ws', clone);
  repoId = repo.id;

  // Two eligible seats for the SHIPPED DEF case, named from the registry the author route validates
  // against — read AFTER the HOME redirect above, since `registry_roster()` reads
  // `$HOME/.config/wicked-council/clis.toml` over the built-in table. See `authorSeats`.
  // Council-enabled seats only: agy is a WORK-only seat since wicked-core#1103 (`enabled_for_council:
  // false`), so it can create but cannot be the distinct evaluator this run needs, and a [claude, agy]
  // pair is refused "no seat distinct from the creator" before the author floor runs.
  const registryKeys = (CoreAdapter.roster() as Array<{ key?: unknown; enabled_for_council?: unknown }>).flatMap((s) =>
    typeof s.key === 'string' && s.enabled_for_council !== false ? [s.key] : [],
  );
  expect(
    registryKeys.length,
    'the built-in council registry must offer two seats, or evaluator\u2260creator cannot be satisfied',
  ).toBeGreaterThanOrEqual(2);
  authorSeats = JSON.stringify(
    // wicked-core#898 (F-EDIT-5 / F-LEARN-3): a codex seat is benched on a worktree-bound run (its
    // commands are refused on hosts whose codex account has no approver), so it is not one of the
    // two ELIGIBLE seats this bound run needs.
    registryKeys.filter((key) => key !== 'codex' && !key.startsWith('codex#')).slice(0, 2).map((key) => ({
      key,
      display_name: key,
      binary: key,
      headless_invocation: `${key} {PROMPT}`,
    })),
  );

}, 120_000);

/**
 * The id the GREEN and RED stand-ins are armed under (crew#922). Since wicked-core#843 (X-MIG M10/M11)
 * `qe-author-tests` is a built-in PRESET: a def registered under that name is refused, and a launch
 * naming it runs the preset. So the stand-in takes its own id; the run is the shipped chain with the
 * author's hands replaced, launched and delivered for real.
 */
const STAND_IN_ID = 'qe-author-tests-standin';

/** Arm a stand-in through the API (the engine validates it as authored). */
async function armQeAuthor(def: WorkflowDef): Promise<void> {
  const res = await registerDef(adapter, def);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(adapter.getWorkflow(def.id)?.phases).toEqual(def.phases);
}

/**
 * The test set the daemon registers for a `qe-author-tests` run, built by the REAL
 * `registerTestSetForRun` over the stand-in run's REAL view (its verify transcript, its repo, its
 * delivery), presented with the identity a built-in preset run carries
 * (`run_identity: {kind: 'preset', name: 'qe-author-tests'}`, seam X2).
 *
 * The daemon classifies a run by the name the engine recorded (never by its phase sequence), so it
 * rightly registers nothing for the stand-in itself — asserted by the callers. What this stands in
 * for is only the NAME; everything the record is built from is the run that just happened.
 */
async function testSetAsPresetRun(runId: string, deliverUrl: string | undefined): Promise<TestSet | null> {
  const views = await adapter.sessionsDetail();
  const real = views.find((v) => v.session.id === runId);
  expect(real, `the run view for ${runId}`).toBeDefined();
  const asPreset: SessionView = {
    ...real!,
    session: {
      ...real!.session,
      run_identity: { kind: 'preset', name: QE_AUTHOR_TESTS_WORKFLOW, user_plan: false, system: false },
    } as SessionView['session'],
  };
  return registerTestSetForRun(
    {
      adapter: {
        runView: async () => asPreset,
        workOutput: (unitId: string) => adapter.workOutput(unitId),
        listRepos: () => adapter.listRepos(),
      },
      audit: AuditLog.noop(),
      index: new TestSetIndex(),
      ...(deliverUrl !== undefined ? { deliveryUrlFor: () => deliverUrl } : {}),
    },
    runId,
  );
}

/** The daemon's own registry: the stand-in, being no `qe-author-tests` run by name, is not in it. */
async function campaignsTestSet(runId: string): Promise<TestSet | undefined> {
  const { body } = await getJson('/api/v1/campaigns');
  return ((body['test_sets'] as TestSet[] | undefined) ?? []).find((s) => s.run_id === runId);
}

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    adapter?.close();
    restoreFloorOptIn();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeScratch(dir);
  }
});

describe('wave 6 end to end — the governed test-authoring journey', () => {
  it('GREEN: verify RUNS the produced e2e under the repo harness, the ENGINE deliver phase opens the PR, the test set is registered, the diff survives completion', async () => {
    process.env['GH_STUB_OUT'] = 'https://github.com/o/r/pull/601';
    await armQeAuthor(standInDef(STAND_IN_ID, 'console.log("launch spec ok");'));
    const launch = await postJson('/api/v1/runs', {
      problem: 'e2e: functional tests for the launch flow',
      clisJson: SEATS,
      // wicked-core#850: SEATS is one seat, so the review cannot be distinct from its creator and
      // the engine refuses it under full assurance (EX-01). This journey is about verify → review →
      // deliver, not assurance: opt in explicitly, disclosed on every receipt.
      reducedAssurance: true,
      workflow: STAND_IN_ID,
      repoRef: repoId,
      humanConfirm: 'none',
      // core ≥ 11d3b66 (core-ts 0.7.24) gates the deliver phase by default (F-E2E-030); this rig's intent is a
      // gate-free run (humanConfirm: 'none'), so it opts out per #543's contract — 'auto' is the explicit opt-out.
      deliverGate: 'auto',
      // deliver DELIBERATELY OMITTED — a repo-scoped code-work def delivers by default (crew#393).
    });
    expect(launch.status).toBe(201);
    const runId = (launch.body as { runId: string }).runId;

    // The run completes AND the wire reports the delivery (the post-terminal resolution is async, so
    // wait for the delivery field itself — status alone is not the finish line).
    const run = await waitForRun(runId, (s) => s['delivery'] === 'delivered', 'delivery:delivered on the run wire', 480_000, {
      untilDeliveryCannotCome: true,
    });
    expect(run.session['status']).toBe('completed');
    expect(run.session['deliverUrl']).toBe('https://github.com/o/r/pull/601');
    const unitIds = run.units.sort((a, b) => a.ord - b.ord).map((u) => u.id.slice(u.id.indexOf(':') + 1));
    const withAcceptance = shippedQeDef().phases.some((p) => p.id === 'acceptance');
    expect(unitIds).toEqual(['recon', 'author', QE_VERIFY_PHASE_ID, 'review', ...(withAcceptance ? ['acceptance'] : []), 'deliver']);
    expect(run.units.every((u) => u.status === 'done')).toBe(true);

    // (0) L1 mirror-first for core #513 (FIX-IT-ALL L8-0b; DES-L1 PR-1A, api-types 0.38.0
    //     `GateEvaluatedEvent.evaluatorVerdict`) — fixed at core-ts 0.7.27: the review unit is an
    //     Evaluator-role agent phase, so the engine parses its `VERDICT:` line (the stub runner answers
    //     `VERDICT: PASS`) and every `gateEvaluated` frame of this GREEN run carries
    //     `evaluatorVerdict: 'PASS'` for the review unit and `null` for the creator/tool units. On an
    //     engine before 0.7.27 the key is absent — the same run stays green under the tolerant read.
    //     Version-guarded so this file passes on BOTH engines (crew CI builds core-ts from core main);
    //     a `'FAIL'`, or any other token, on a GREEN run is wrong on every engine.
    {
      const { body: evBody } = await getJson(`/api/v1/runs/${runId}/events`);
      const events = evBody['events'] as Array<Record<string, unknown>>;
      const review = run.units.find((u) => u.id.endsWith(':review'))!;
      const gates = events.filter((e) => e['type'] === 'gateEvaluated');
      expect(gates.length).toBeGreaterThan(0);
      for (const g of gates) {
        const verdict = g['evaluatorVerdict'] ?? null;
        if (g['ord'] === review.ord) {
          if (coreTsAtLeast(0, 7, 27)) expect(verdict, `review unit ord ${String(g['ord'])} evaluatorVerdict`).toBe('PASS');
          else expect(['PASS', null], `review unit ord ${String(g['ord'])} evaluatorVerdict (pre-0.7.27 engine: tolerant)`).toContain(verdict);
        } else {
          expect(verdict, `non-evaluator unit ord ${String(g['ord'])} evaluatorVerdict`).toBeNull();
        }
      }
      // The layer denies into the GATE, never the run: a green run has no verdict_not_pass escalation.
      expect(events.filter((e) => e['type'] === 'gateEscalated' && e['denialSource'] === 'evaluator_verdict')).toEqual([]);
    }

    // (1) The VERIFY phase RAN the produced e2e under the repository's own harness — the marker the
    //     shim prints is in the verify unit's transcript, and the summary counts it (R4-r2 / F-7R2-015).
    const verify = run.units.find((u) => u.id.endsWith(`:${QE_VERIFY_PHASE_ID}`))!;
    const verifyOut = await unitOutput(runId, verify.ord);
    expect(verifyOut).toContain('QE-E2E-RAN e2e/launch.spec.mjs');
    expect(verifyOut).toContain('launch spec ok');
    expect(verifyOut).toContain(`${QE_VERIFY_SUMMARY_MARKER} produced=1 executed=1 passed=1 failed=0 not_executed=0 plan=tests/PLAN-launch.md`);
    expect(verifyOut).toContain('qe-verify: PASS');
    if (withAcceptance) {
      const acceptance = run.units.find((u) => u.id.endsWith(':acceptance'))!;
      const evidence = await unitOutput(runId, acceptance.ord);
      expect(evidence).toContain('QE-E2E-RAN e2e/launch.spec.mjs');
      expect(evidence).toContain('launch spec ok');
      expect(evidence).toContain('QE-E2E-ACCEPTED LC-1');
    }

    // (2) The DELIVER phase — not the worker — opened the PR: the author unit is a file-writing tool
    //     with no gh in its command, the deliver unit's transcript ends in the PR URL, and the
    //     delivery record (which only the engine's deliver phase can produce) is on the wire.
    const author = run.units.find((u) => u.id.endsWith(':author'))!;
    expect((author.tool_cmd ?? []).join(' ')).not.toContain('gh ');
    expect(await unitOutput(runId, author.ord)).not.toContain('pull/601');
    const deliver = run.units.find((u) => u.id.endsWith(':deliver'))!;
    expect((deliver.tool_cmd ?? []).join(' ')).toContain('gh pr create');
    // The PR URL is the script's last verdict line; only the trusted sentinel follows it (crew#739).
    const deliverLines = (await unitOutput(runId, deliver.ord)).trim().split('\n');
    expect(deliverLines.at(-1)).toMatch(/^deliver: OUTCOME [0-9a-f]{32} pr$/);
    expect(deliverLines.at(-2)).toBe('https://github.com/o/r/pull/601');
    // …and the delivery is REAL on the local origin: the run branch carries the produced files.
    expect(originBranches()).toContain(`wicked/${runId}`);
    const files = git(origin, 'show', '--name-only', '--format=', `wicked/${runId}`).trim().split('\n');
    expect(files).toContain('e2e/launch.spec.mjs');
    expect(files).toContain('tests/PLAN-launch.md');

    // (3) The TEST SET a `qe-author-tests` run registers (F-7R2-014) — the Test landing's data — built
    //     from this run by the real registration (crew#922: the stand-in carries its own name, so the
    //     daemon itself rightly files none for it).
    expect(await campaignsTestSet(runId)).toBeUndefined();
    const set = (await testSetAsPresetRun(runId, String(run.session['deliverUrl'])))!;
    expect(set).not.toBeNull();
    expect(set).toMatchObject({
      id: `testset-${runId}`,
      workflow_id: QE_AUTHOR_TESTS_WORKFLOW,
      repo_ref: repoId,
      repo_name: 'qe-author-e2e-ws',
      run_status: 'completed',
      verify_status: 'done',
      verified: true,
      produced: 1,
      executed: 1,
      passed: 1,
      failed: 0,
      not_executed: 0,
      plan: 'tests/PLAN-launch.md',
      harnesses: ['playwright'],
      deliverUrl: 'https://github.com/o/r/pull/601',
    });
    expect(set.files).toEqual([{ path: 'e2e/launch.spec.mjs', harness: 'playwright', status: 'passed' }]);

    // (4) The run page keeps its files view after completion (F-7R2-013): worktree or branch, the
    //     diff answers 200 and names the produced files.
    //     crew#1057: this read can race the delivered-worktree sweep; a failure says what the route answered.
    const diff = await getJson(`/api/v1/runs/${runId}/diff?base=merge-base`);
    expect(diff.status, JSON.stringify(diff.body)).toBe(200);
    expect(['worktree', 'branch']).toContain(diff.body['source']);
    expect(String(diff.body['diff'])).toContain('launch.spec.mjs');
  }, 540_000);

  it('RED (R4-r2 floor): a produced e2e that FAILS under the harness fails the run — no PR, no branch, a red test set', async () => {
    process.env['GH_STUB_OUT'] = 'https://github.com/o/r/pull/602';
    await armQeAuthor(standInDef(STAND_IN_ID, 'console.log("launch spec about to fail"); process.exit(1);'));
    const launch = await postJson('/api/v1/runs', {
      problem: 'e2e: tests that do not pass must not ship',
      clisJson: SEATS,
      // wicked-core#850: SEATS is one seat, so the review cannot be distinct from its creator and
      // the engine refuses it under full assurance (EX-01). This journey is about verify → review →
      // deliver, not assurance: opt in explicitly, disclosed on every receipt.
      reducedAssurance: true,
      workflow: STAND_IN_ID,
      repoRef: repoId,
      humanConfirm: 'none',
      // core ≥ 11d3b66 (core-ts 0.7.24) gates the deliver phase by default (F-E2E-030); this rig's intent is a
      // gate-free run (humanConfirm: 'none'), so it opts out per #543's contract — 'auto' is the explicit opt-out.
      deliverGate: 'auto',
    });
    expect(launch.status).toBe(201);
    const runId = (launch.body as { runId: string }).runId;

    const run = await waitForRun(runId, (s) => TERMINAL.has(String(s['status'])), 'terminal status', 480_000);
    expect(run.session['status']).toBe('failed');
    expect(run.session['delivery']).toBe('none');
    const verify = run.units.find((u) => u.id.endsWith(`:${QE_VERIFY_PHASE_ID}`))!;
    expect(verify.status).toBe('rejected');
    // The refusal names the R4-r2 rung: the produced test FAILED under the harness (not a missing
    // harness, not a produced=0 floor) — review L-7 of #536 tightened this from a catch-all.
    expect(String(verify.denial_reason ?? '')).toMatch(/failed under the repository harness|status=failed/);
    // The deliver phase never ran: nothing reached the origin, no PR-equivalent exists anywhere.
    expect(run.units.find((u) => u.id.endsWith(':deliver'))?.status).not.toBe('done');
    expect(originBranches()).not.toContain(`wicked/${runId}`);

    // The red test set a `qe-author-tests` run registers, built from this run (crew#922, see GREEN).
    expect(await campaignsTestSet(runId)).toBeUndefined();
    const set = (await testSetAsPresetRun(runId, undefined))!;
    expect(set).not.toBeNull();
    expect(set).toMatchObject({ verified: false, run_status: 'failed', verify_status: 'rejected' });
    expect('deliverUrl' in set).toBe(false);
  }, 540_000);

  it('SHIPPED DEF via POST /testing/author: a run whose author produced nothing is refused BEFORE deliver — whichever rung refuses (skill routing, the author floor, verify’s produced=0) — and never delivers', async () => {
    process.env['GH_STUB_OUT'] = 'https://github.com/o/r/pull/603';
    // X-MIG M11: `qe-author-tests` is the engine's built-in preset, seeded at boot — nothing to arm
    // (a def registered under a built-in name is refused: a launch resolves the preset first).
    const launch = await postJson('/api/v1/testing/author', {
      problem: 'e2e: functional tests for the launch flow',
      repoRefs: [repoId],
      ungated: true,
      // Named, never defaulted: the production-roster fallback benches every seat under this suite's
      // scratch HOME and the run dies at `dead_seat` before the author floor. See `authorSeats`.
      clisJson: authorSeats,
    });
    expect(launch.status).toBe(201);
    expect(launch.body['workflow']).toBe(QE_AUTHOR_TESTS_WORKFLOW);
    const runId = (launch.body as { runId: string }).runId;
    // The catalog serves the def the launch used, and the run's units are the def's phases + deliver.
    const wf = await getJson(`/api/v1/workflows/${QE_AUTHOR_TESTS_WORKFLOW}`);
    expect(wf.status).toBe(200);

    // Nothing was produced, so nothing ships: under the stub engine the run is refused at the first
    // skill-routed unit when no skills root is available (this rig has none), and otherwise at the
    // author's evidence floor / verify's `produced=0` refusal — every one of those is a rejection
    // BEFORE the deliver phase, which therefore never ran. Since wicked-core #477 (core#464) the
    // rungs differ in HOW the run rests: a FOLD denial — the author's pinned evidence floor (or,
    // with wicked-core #476, the creator's repo-checks floor) — no longer ends the run `failed`; it
    // PARKS `awaiting_human` at the engine's escalation gate with `gateEscalated.condition:
    // 'floor_failed'`, and the terminal state is decided there (a reject cancels). A dispatch-time
    // refusal or verify's Tool exit ≠ 0 (the RED case above) is not a fold denial and still ends
    // `failed`. Whichever rung refuses: nothing reaches the origin, no PR-equivalent exists.
    let run = await waitForRun(
      runId,
      (s) => TERMINAL.has(String(s['status'])) || s['status'] === 'awaiting_human',
      'terminal status or the escalation gate',
      480_000,
    );
    // wicked-core#843 (X-MIG M10): `qe-author-tests` is a built-in PRESET now — a team run the PA
    // scopes first, whose rev-2 plan holds at a `plan_approval` gate (high risk). Approving the plan
    // is the operator's ordinary step; it is not one of the refusing rungs this case pins.
    for (let i = 0; i < 3 && run.session['status'] === 'awaiting_human'; i++) {
      const gate = await getJson(`/api/v1/runs/${runId}/gate`);
      if (!String(gate.body['prompt'] ?? '').startsWith('Approve plan rev')) break;
      const ok = await postJson(`/api/v1/runs/${runId}/gate`, { approve: true });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      await new Promise((r) => setTimeout(r, 300));
      run = await waitForRun(
        runId,
        (s) => TERMINAL.has(String(s['status'])) || s['status'] === 'awaiting_human',
        'terminal status or the escalation gate after the plan approval',
        480_000,
      );
    }
    if (run.session['status'] === 'awaiting_human') {
      const { body: evBody } = await getJson(`/api/v1/runs/${runId}/events`);
      // UNTYPED on purpose: the additive `gateEscalated` fields reach crew's wire types with #559;
      // this pins the ENGINE's contract, not the mirror.
      const events = evBody['events'] as Array<Record<string, unknown>>;
      const gates = events.filter((e) => e['type'] === 'gateEscalated');
      expect(gates.length, 'the pause is a denial gate').toBeGreaterThanOrEqual(1);
      const gate = gates[gates.length - 1]!;
      expect(gate['condition']).toBe('floor_failed');
      // The floor family `actor.rs::denial_class` folds into `floor_failed`: the rung the stub
      // reaches is the author's pinned evidence floor; the creator repo-checks floor is the other.
      expect(['pinned_validator', 'substance', 'deliverables', 'repo_checks', 'repo_checks_timeout']).toContain(gate['denialSource']);
      expect(gate['defGate']).toBe(false);
      const denied = run.units.find((u) => u.ord === gate['ord']);
      expect(denied?.status, 'the denied unit is rejected while the run waits').toBe('rejected');
      expect(denied?.id.endsWith(':deliver'), 'the refusing rung is BEFORE deliver').toBe(false);
      expect(events.some((e) => e['type'] === 'sessionFailed')).toBe(false);
      expect(run.session['delivery']).toBe('none');
      expect(originBranches()).not.toContain(`wicked/${runId}`);
      // REJECT the gate → the engine cancels the run. core#456: a DIRTY tree is retained (and the
      // wire says so), a clean one is reaped — the frame and the disk must agree. The author
      // produced nothing, but the creator's repo-checks floor (wicked-core#476) may have
      // provisioned into the tree before denying, so which of the two it is belongs to the
      // engine; the invariant is that the wire never claims a retention the disk does not show
      // (or the reverse), and that no `sessionFailed` was ever booked.
      const decided = await postJson(`/api/v1/runs/${runId}/gate`, { approve: false });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      expect(decided.body['status']).toBe('cancelled');
      run = await waitForRun(runId, (s) => TERMINAL.has(String(s['status'])), 'terminal status after the gate reject', 120_000);
      expect(run.session['status']).toBe('cancelled');
      // crew#1509: the engine emits runCancelled after at most 500 ms of reap and the reap goes on, so a dirty
      // tree's worktreeRetained may follow it, and a clean tree may still be on disk being deleted. Wire and disk
      // are compared once the reap has settled (tests/support/cancel-reap.ts), never mid-reap.
      const workdir = run.session['workdir'];
      const settled = await waitFor(async () => {
        // The disk first, then the trail: the trail read is at least as fresh as what the disk showed.
        const onDisk = typeof workdir === 'string' && existsSync(workdir);
        const { body: trailBody } = await getJson(`/api/v1/runs/${runId}/events`);
        const trail = trailBody['events'] as Array<Record<string, unknown>>;
        return reapSettled(trail, onDisk) ? { trail, onDisk } : null;
      }, 'the cancelled run\'s worktree reap to settle', 60_000);
      expect(cancelBooked(settled.trail), 'the cancel is booked; only a retention frame may follow it').toBe(true);
      expect(settled.trail.some((e) => e['type'] === 'sessionFailed')).toBe(false);
      const retained = settled.trail.some((e) => e['type'] === 'worktreeRetained');
      expect(retained, 'retained on the wire ⇔ the worktree is still on disk').toBe(settled.onDisk);
    } else {
      // A dispatch-time refusal or a Tool-executor exit ≠ 0 is not a fold denial: still terminal.
      expect(run.session['status']).toBe('failed');
    }
    expect(run.session['delivery']).toBe('none');
    const planned = run.units.sort((a, b) => a.ord - b.ord).map((u) => u.id.slice(u.id.indexOf(':') + 1));
    // The preset's plan (wicked-core#843) leads with the PA's `pa-scope` and the floor may add steps;
    // the def's own chain is still there, in order.
    const chain = ['recon', 'author', QE_VERIFY_PHASE_ID, 'review'];
    if (shippedQeDef().phases.some((p) => p.id === 'acceptance')) chain.push('acceptance');
    expect(planned.filter((p) => chain.includes(p))).toEqual(chain);
    expect(run.units.some((u) => u.status === 'rejected')).toBe(true);
    expect(run.units.find((u) => u.id.endsWith(':deliver'))?.status).not.toBe('done');
    expect(originBranches()).not.toContain(`wicked/${runId}`);
    // …and it is filed under its repo's label group from launch (F-7R2-014).
    const { body } = await getJson('/api/v1/campaigns');
    const groups = body['groups'] as Array<{ label: string; runs: Array<{ runId: string }> }>;
    expect(groups.find((g) => g.label === 'qe-tests-qe-author-e2e-ws')?.runs.some((r) => r.runId === runId)).toBe(true);
    expect(existsSync(join(dir, 'audit.log'))).toBe(true);
  }, 540_000);
});
