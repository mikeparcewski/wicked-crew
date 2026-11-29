// Properties the test suite itself must hold for its results to mean anything (crew#396) —
// crew's mirror of wicked-core's tests/harness_hygiene.rs.
//
// The disease: crew's integration tests boot the REAL engine (CoreAdapter → Core.spawn/spawnStub;
// the Rust actor reads `process.env` at spawn time), and an un-armed engine writes to the
// OPERATOR's real home — junk NDJSON appended to `~/.something-wicked/wicked-apps/
// emit-outbox.ndjson` (227MB accumulated), `~/.wicked-worker/claude/settings.json` rewritten with
// the deny fence (hooks/plugins/commands deleted) on every worker spawn. The cure is ONE shared
// arming point, `tests/setup/hermetic-home.ts`, evaluated before any test code runs.
//
// These guards make the cure self-defending: a NEW test that boots the engine is armed by the
// setup file without knowing it exists, and every way the arming can silently rot — the setup
// file dropped from vitest.config.ts, the env unset at daemon boot, a child spawned with a
// stripped env — fails HERE, loudly, naming the fix.

process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreAdapter } from '../src/core/adapter.js';
import { createServer } from '../src/api/server.js';
import { RETIRED_ENV } from '../src/core/retired-env.js';
import { resolveMemoryDbPath } from '../src/core/estate-mcp-client.js';
import { projectGraphRoot } from '../src/projects/graph-paths.js';
import { crewStateHome } from '../src/projects/state-home.js';
import { resolveSkillsRoot } from '../src/skills/store.js';
import { removeScratch } from './setup/scratch.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');

/** True when `p` is inside `root` (or is `root`). */
function isInside(p: string, root: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Assert one armed env var: present, absolute, under the OS temp root, never under `realDir`. */
function expectArmed(name: string, realDir: string): string {
  const armed = process.env[name];
  expect(
    armed,
    `${name} is not set. Every vitest process must be armed by tests/setup/hermetic-home.ts ` +
      `(registered in vitest.config.ts setupFiles) BEFORE any test code runs — un-armed, ` +
      `test-spawned engines write into the operator's real ${realDir} (crew#396).`,
  ).toBeTruthy();
  expect(isAbsolute(armed as string), `${name} must be an absolute path, got: ${armed}`).toBe(true);
  expect(
    isInside(armed as string, realDir),
    `${name} (${armed}) points INTO the operator's real ${realDir} — the arming exists to point ` +
      `AWAY from it (crew#396).`,
  ).toBe(false);
  expect(
    isInside(armed as string, tmpdir()),
    `${name} (${armed}) is not under the OS temp root ${tmpdir()} — the hermetic base must be ` +
      `disposable per process (tests/setup/hermetic-home.ts).`,
  ).toBe(true);
  return armed as string;
}

describe('hermetic env arming (tests/setup/hermetic-home.ts)', () => {
  it('the emit-outbox override is armed away from the real ~/.something-wicked', () => {
    expectArmed('WICKED_APPS_EMIT_DEADLETTER', join(homedir(), '.something-wicked'));
  });

  it('the worker-config home is armed away from the real ~/.wicked-worker', () => {
    expectArmed('WICKED_WORKER_HOME', join(homedir(), '.wicked-worker'));
  });

  it('the bus data dir is armed away from the real ~/.something-wicked', () => {
    expectArmed('WICKED_BUS_DATA_DIR', join(homedir(), '.something-wicked'));
  });

  it('the system settings file is armed away from the real ~/.config/wicked-core', () => {
    // One path segment, not `join('.config', '<name>')` — the core-checkout audit
    // (core-checkout-policy.test.ts) fires on the quoted checkout name, and this is the
    // engine's CONFIG dir, not the sibling checkout it polices.
    expectArmed('WICKED_CREW_SYSTEM_SETTINGS', join(homedir(), '.config/wicked-core'));
  });

  it('the audit log is armed away from the real ~/.wicked-crew (the project graphs follow the armed state home)', () => {
    expectArmed('WICKED_CREW_AUDIT_LOG', join(homedir(), '.wicked-crew'));
    expect(projectGraphRoot()).toBe(join(crewStateHome(), 'project-graphs'));
    expect(relative(join(homedir(), '.wicked-crew'), projectGraphRoot()).startsWith('..')).toBe(true);
  });

  it('no retired variable from the operator shell reaches a test, or a daemon a test spawns (crew#2017)', () => {
    // Each spawned daemon spreads process.env; a retired variable there would make its boot act on the operator's
    // real files (the retired store copy). The harness clears them all before any test file loads.
    for (const name of RETIRED_ENV) expect(process.env[name], name).toBeUndefined();
  });

  it('the evals knowledge db is armed away from the real ~/.wicked-estate', () => {
    // The engine's evals seams default `knowledgeDb` to `~/.wicked-estate/knowledge.db`
    // (evals.rs `default_knowledge_db()` — HOME-derived, NOT a dbPath sidecar), and crew's
    // adapter omits the arg in production. Un-armed, testing-routes' real-seam corpus import
    // writes `evals:` junk into the OPERATOR's real estate knowledge store — the store the
    // mem/search domains answer from (crew#396).
    expectArmed('WICKED_CREW_KNOWLEDGE_DB', join(homedir(), '.wicked-estate'));
  });

  it('the memory store resolves into the armed state home, never an inherited operator store (crew#1128)', () => {
    // An exported WICKED_MEMORY_DB outranks the state home in the ladder, so the harness clears it: the governance
    // evals hand the resolved store to the engine's memory axis, which would read the operator's memories.
    expect(process.env['WICKED_MEMORY_DB']).toBeUndefined();
    expect(resolveMemoryDbPath()).toBe(join(crewStateHome(), 'mcp', 'memory.db'));
  });

  it('the walkthrough evidence roots are armed away from the real ~/.wicked (WT-W1)', () => {
    // Every repo-bound launch mints `<WICKED_WALKTHROUGH_DIR>/<runId>/author`; un-armed, a test
    // launch would create it under the operator's home.
    expectArmed('WICKED_WALKTHROUGH_DIR', join(homedir(), '.wicked'));
  });

  it('the daemon STATE HOME is armed away from the real ~/.wicked-crew — the skills root has no override of its own, by design', () => {
    // Every `createServer` boot runs the skills seam over `<state home>/skills` (skills keystone,
    // codex round 5: the root is not a setting and has no env override — `WICKED_CREW_SKILLS_ROOT`
    // is retired). Un-armed, an in-process boot resolves the operator's REAL `~/.wicked-crew` and
    // the seam would seed, publish into or reap from the operator's real skills root. The harness
    // configures the state home the way the CLI does (`setCrewStateHome`).
    const stateHome = crewStateHome();
    const real = join(homedir(), '.wicked-crew');
    expect(stateHome === real || stateHome.startsWith(real + sep), `crewStateHome() resolves to ${stateHome} — under the operator's real ~/.wicked-crew`).toBe(false);
    expect(isInside(stateHome, tmpdir()), `crewStateHome() (${stateHome}) is not under the OS temp root — the hermetic base must be disposable per process`).toBe(true);
    expect(resolveSkillsRoot()).toBe(join(stateHome, 'skills'));
    expect(process.env['WICKED_CREW_SKILLS_ROOT'], 'the retired root override must not be armed — it has no effect').toBeUndefined();
  });

  it('the skills plugin source is armed away from the real ~/.claude', () => {
    // (The seam never writes into the user's CLI directories — design v3.2 §1 — so there is no
    // mirror home to arm; see tests/skills-no-user-cli-writes.test.ts.)
    expectArmed('WICKED_CREW_SKILLS_SOURCE', join(homedir(), '.claude'));
    expect(process.env['WICKED_CREW_SKILLS_MIRROR_HOME']).toBeUndefined();
  });

  it('the setup file is registered in vitest.config.ts (the arming has no other entry point)', () => {
    const config = readFileSync(join(PKG_ROOT, 'vitest.config.ts'), 'utf8');
    expect(
      config.includes('tests/setup/hermetic-home.ts'),
      'vitest.config.ts no longer lists tests/setup/hermetic-home.ts in setupFiles — without it ' +
        'every test-spawned engine writes into the operator\'s real home (crew#396).',
    ).toBe(true);
  });
});

describe('the daemon boot unset window (applyWorkerConfigRoot, crew#396)', () => {
  // The regression this pins: `createServer` applies the persisted `worker_config_root` at boot,
  // and an EMPTY settings store used to DELETE `WICKED_WORKER_HOME` — un-arming the process after
  // the harness armed it, so every later worker spawn re-sanitized the operator's REAL
  // ~/.wicked-worker. Every integration test boots exactly this way (fresh temp db, no persisted
  // root); if this test fails, so does the whole hermetic guarantee.
  let dir: string;

  afterAll(() => {
    if (dir) removeScratch(dir);
  });

  it('booting over an empty settings store KEEPS the armed worker home', async () => {
    const armed = process.env['WICKED_WORKER_HOME'];
    expect(armed).toBeTruthy();

    dir = mkdtempSync(join(tmpdir(), 'hygiene-boot-'));
    const adapter = new CoreAdapter({ dbPath: join(dir, 'core.db'), stub: true });
    adapter.getSettings = async () => ({ graphNodeLimit: 150 }); // no worker_config_root persisted
    const app = await createServer(adapter, {
      projectEvents: { disabled: true },
      auditPath: join(dir, 'audit.log'),
      studioRoot: join(dir, 'no-studio'),
    });
    try {
      expect(
        process.env['WICKED_WORKER_HOME'],
        'createServer over an empty settings store un-armed WICKED_WORKER_HOME — the ' +
          'applyWorkerConfigRoot fallback (src/api/seat-signin.ts BOOT_WORKER_HOME) must restore ' +
          'the boot-time env, or every worker spawn after boot lands in the real ~/.wicked-worker ' +
          '(crew#396).',
      ).toBe(armed);
    } finally {
      await app.close();
      adapter.close();
    }
  });
});

// ── Source scan: children must inherit the arming ────────────────────────────────────────────────
//
// Arming `process.env` covers the in-process engine and every child spawned WITHOUT an `env:`
// option (Node children inherit the parent env by default — that is how mcp-server.test.ts's dist
// CLI child stays hermetic). The one way a new test can undo it is spawning a child with a
// STRIPPED env: `spawn(cmd, { env: { ONLY: 'this' } })` drops the arming, and if that child boots
// the engine it writes into the real home again. So: any `env:` handed to a child-process API in
// the tests tree must either spread `...process.env` or re-state the arming explicitly.

/** How much source to inspect after a spawn-ish call before deciding what it passes. */
const WINDOW = 500;

/** Fewest spawn sites the scan must find before its verdict means anything (currently ~30). */
const MIN_SPAWN_SITES = 15;

/**
 * The child-process call tokens the scan inspects — the async AND sync spellings, because this
 * suite idiomatically uses both (`spawnSync` in deliverable-floor, `execFileSync` in a dozen
 * files); a new test written by imitation picks whichever it saw last. `allowMember` admits
 * `cp.spawnSync(`-style member calls (a namespace import of node:child_process drops the arming
 * exactly as hard as a named import); it stays OFF for `exec(` so `db.exec(` / `regex.exec(` —
 * other APIs entirely — don't false-positive. (`cp.exec(` is the one residual blind spot that
 * buys; every other spelling of a child-process call is covered.)
 */
const SPAWN_CALLS: ReadonlyArray<{ token: string; allowMember: boolean }> = [
  { token: 'spawn(', allowMember: true },
  { token: 'fork(', allowMember: true },
  { token: 'execFile(', allowMember: true },
  { token: 'spawnSync(', allowMember: true },
  { token: 'execFileSync(', allowMember: true },
  { token: 'execSync(', allowMember: true },
  { token: 'exec(', allowMember: false },
];

function testSourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      out.push(...testSourcesUnder(p));
    } else if (/\.(test\.)?[mc]?ts$/.test(entry) || entry.endsWith('.mjs')) {
      out.push(p);
    }
  }
  return out;
}

describe('test-spawned children keep the hermetic env (source scan)', () => {
  it('every child-process env: override spreads process.env or re-states the arming', () => {
    const sources = testSourcesUnder(join(PKG_ROOT, 'tests')).filter(
      // This file quotes the very patterns it looks for, so scanning it flags itself.
      (p) => !p.endsWith('harness-hygiene.test.ts'),
    );
    expect(sources.length).toBeGreaterThan(10);

    let spawnSites = 0;
    const stripped: string[] = [];

    for (const path of sources) {
      const src = readFileSync(path, 'utf8');
      const file = relative(PKG_ROOT, path);
      // Identifier tails like `respawn(` are not calls to these — excluded by requiring a
      // non-word character before the match. Member calls are per-token (SPAWN_CALLS above).
      for (const { token: call, allowMember } of SPAWN_CALLS) {
        for (let idx = src.indexOf(call); idx !== -1; idx = src.indexOf(call, idx + 1)) {
          const before = idx === 0 ? ' ' : src[idx - 1]!;
          if (/[\w$]/.test(before)) continue;
          if (before === '.' && !allowMember) continue;
          spawnSites += 1;
          const window = src.slice(idx, idx + WINDOW);
          // `env:` passes a custom env inline; shorthand `{ env }` / `, env,` passes one built
          // elsewhere in the file (the engine-link-verification idiom). Neither present → the
          // child inherits the parent env, which setup armed.
          const inlineEnv = window.includes('env:');
          const shorthandEnv = !inlineEnv && /[{,]\s*env\s*[,}]/.test(window);
          if (!inlineEnv && !shorthandEnv) continue;
          // Inline: the object literal is in the window — judge the window. Shorthand: the
          // variable's construction is usually ABOVE the call, outside the forward window — judge
          // the whole file. (A file mixing one armed and one stripped custom env can slip the
          // file-level check; the runtime home-hygiene gate still catches what it writes.)
          const scope = inlineEnv ? window : src;
          const keepsArming =
            scope.includes('...process.env') ||
            (scope.includes('WICKED_APPS_EMIT_DEADLETTER') && scope.includes('WICKED_WORKER_HOME'));
          if (!keepsArming) {
            const line = src.slice(0, idx).split('\n').length;
            stripped.push(`${file}:${line}`);
          }
        }
      }
    }

    expect(
      spawnSites,
      `scanned only ${spawnSites} child-process call sites — the scan is not finding them, so a ` +
        `pass here would be vacuous`,
    ).toBeGreaterThanOrEqual(MIN_SPAWN_SITES);
    expect(
      stripped,
      `these test child-process calls pass an env: that DROPS the hermetic arming ` +
        `(tests/setup/hermetic-home.ts) — a child that boots the engine with that env writes into ` +
        `the operator's real ~/.something-wicked and ~/.wicked-worker (crew#396). Spread ` +
        `\`...process.env\` into the env, or re-state WICKED_APPS_EMIT_DEADLETTER and ` +
        `WICKED_WORKER_HOME explicitly: ${JSON.stringify(stripped)}`,
    ).toEqual([]);
  });
});
