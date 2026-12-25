// Keep the test suite out of the operator's REAL home directory (crew#396).
//
// Crew's integration tests boot the REAL engine in-process (`CoreAdapter` → `Core.spawn` /
// `Core.spawnStub`; the Rust actor reads `process.env` at spawn time) and spawn the dist CLI as a
// child (which inherits `process.env`). Un-armed, one vitest run:
//
//   - appended ~640KB / 1,304 junk NDJSON events to the real
//     `~/.something-wicked/wicked-apps/emit-outbox.ndjson` (the engine's emit dead-letter spool —
//     it accumulated 227MB of test junk before this file existed), and
//   - REWROTE `~/.wicked-worker/claude/settings.json` with the deny fence, deleting the operator's
//     hooks/, plugins/, commands/, settings.local.json there (acp_runner.rs re-sanitizes the
//     worker config home on EVERY worker spawn), and
//   - read/REWROTE the operator's real `~/.config/wicked-core/settings.json` (every
//     `createServer` boot reads it; any `PUT /settings` test rewrote it), and
//   - appended to the operator's real `~/.wicked-crew/audit.log`.
//
// This is crew's mirror of wicked-core#311 (`emit::hermetic_test_spool()` +
// `spawn::hermetic_test_worker_home()`, armed pre-main via `#[ctor]`): ONE shared helper, a
// per-process temp base, set before any test code runs, never unset. `setupFiles` is vitest's
// pre-main — it is evaluated before the test file (and everything it imports) loads, so even
// module-scope engine boots see the armed env, and every child process inherits it.
//
// The engine-side seams this arms (all pre-existing; the leak was that no crew test set them):
//   WICKED_APPS_EMIT_DEADLETTER   emit.rs `deadletter_path()` — the outbox spool FILE
//   WICKED_WORKER_HOME            acp_runner.rs `worker_config_home()` — the worker-config BASE dir
//   WICKED_BUS_DATA_DIR           wicked-bus lib/paths.js — the bus's data dir (createServer's
//                                 project-events seam opens the bus with its own resolution, which
//                                 defaults to `~/.something-wicked/wicked-bus/`; observed creating
//                                 bus.db there during a fake-$HOME probe of daemon-bridge)
// And the crew-side seams:
//   WICKED_CREW_SYSTEM_SETTINGS   core/adapter.ts `settingsFilePath()` — the system settings.json
//                                 (this one also stops boot from importing the operator's real
//                                 `worker_config_root` into the armed env)
//   WICKED_CREW_AUDIT_LOG         api/audit.ts `defaultAuditPath()`
//   WICKED_CREW_KNOWLEDGE_DB      core/adapter.ts `governanceKnowledgeDb()` — the estate knowledge
//                                 db the evals seams hand the engine. Un-armed, the engine
//                                 resolves `~/.wicked-estate/knowledge.db` (evals.rs
//                                 `default_knowledge_db()` is HOME-derived, NOT a dbPath
//                                 sidecar), so testing-routes' real-seam corpus import wrote
//                                 `evals:` junk into the OPERATOR's real estate knowledge store
//                                 — the store the mem/search domains answer from (observed:
//                                 knowledge.db + -shm + -wal created in a fake-$HOME probe).
//
// `applyWorkerConfigRoot` (api/seat-signin.ts) restores the value armed here — the process's
// boot-time env — whenever the settings store has no `worker_config_root`, so a daemon booted over
// empty settings can no longer reopen the un-armed window mid-suite.
//
// `tests/harness-hygiene.test.ts` is the regression guard: it fails loudly if this file stops
// being registered, stops arming, or a new test spawns a child with a stripped env.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { trackHermeticBridges } from './hermetic-bridges.js';
import { RETIRED_ENV } from '../../src/core/retired-env.js';
import { setCrewStateHome } from '../../src/projects/state-home.js';

// One base dir and one exit listener per PROCESS, however many files the worker runs — the same
// guard `isolate-workflow-overlay.ts` documents (vitest's forks pool usually means one file per
// process, but that default is not ours to hold still).
const KEY = '__wickedCrewHermeticHome';
const slot = globalThis as typeof globalThis & { [KEY]?: string };

if (slot[KEY] === undefined) {
  const base = mkdtempSync(join(tmpdir(), 'wicked-crew-hermetic-'));
  mkdirSync(join(base, 'worker-home'), { recursive: true });
  slot[KEY] = base;
  const stopBridges = trackHermeticBridges(join(base, 'state-home', 'interactive', 'docs'));

  // Best-effort: an `exit` handler must be synchronous, and a worker killed outright never runs
  // it. The base is under the OS temp root either way.
  process.on('exit', () => {
    stopBridges();
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      /* the OS owns temp cleanup from here */
    }
  });
}

const base = slot[KEY];

// Re-asserted per FILE, not just per process: a test that re-aims one of these at its own fixture
// must not leak that choice into whatever file the worker picks up next. Never unset — an unset
// window is exactly the disease (crew#396).
process.env['WICKED_APPS_EMIT_DEADLETTER'] = join(base, 'emit-outbox.ndjson');
process.env['WICKED_WORKER_HOME'] = join(base, 'worker-home');
process.env['WICKED_BUS_DATA_DIR'] = join(base, 'wicked-bus');
process.env['WICKED_CREW_SYSTEM_SETTINGS'] = join(base, 'wicked-core-settings.json');
process.env['WICKED_CREW_AUDIT_LOG'] = join(base, 'audit.log');
process.env['WICKED_CREW_KNOWLEDGE_DB'] = join(base, 'knowledge.db');
// WT-W1: every repo-bound launch mints an evidence root (`api/recording.ts` walkthroughRootDir) —
// un-armed, a test launch would create `~/.wicked/walkthroughs/<runId>` in the operator's home.
process.env['WICKED_WALKTHROUGH_DIR'] = join(base, 'walkthroughs');
// The in-flight check's records (src/inspect): un-armed, a test boot's `recover()` would read and settle the operator's
// real `~/.wicked/inspections`.
process.env['WICKED_CREW_INSPECTIONS_DIR'] = join(base, 'inspections');
// crew#1763: a fresh memory store picks the Model2Vec embedder, which the engine fetches from Hugging Face
// (minishlab/potion-base-8M, ~30 MB) into `$HOME/.cache/huggingface` on the actor's boot path. A test that boots an
// engine under its own fresh HOME (tests/setup/temp-home.ts) re-downloads it per test, and every route that waits on
// the actor waits on that download: `/health` (its chat-workflow read) timed out at 30 s in the v0.18.20 Release. The
// lexical embedder is the engine's offline choice for a fresh store; no test reads semantic recall.
process.env['WICKED_MEMORY_EMBEDDER'] = 'hash';
// crew#2013 (crew#2017 round 2): a retired variable the operator's shell still exports must not reach a test or
// a daemon a test spawns (each spreads process.env): its boot would act on the operator's real files. A test that
// exercises a retired variable passes it explicitly.
for (const name of RETIRED_ENV) delete process.env[name];
// The daemon STATE HOME itself (crew#353's seam): every durable store without a per-store override
// — and the skills root, which has NO override by design (skills keystone, codex round 5: the root
// is `<state home>/skills`, full stop; `WICKED_CREW_SKILLS_ROOT` is retired) — resolves under
// `crewStateHome()`. The CLI configures it from `--db`; an in-process `createServer` test boot
// never does, so un-armed it would be the operator's REAL `~/.wicked-crew` — and the skills seam
// would seed, publish into or reap generations from the operator's real skills root. Armed here to
// a temp dir, the same way the CLI arms it (`setCrewStateHome`); a test that needs the historical
// homedir default unconfigures it for that assertion and restores the armed value after.
setCrewStateHome(join(base, 'state-home'));
// The skills seam's plugin SOURCE: every `createServer` boot seeds `<state home>/skills` from the
// installed wicked-garden plugin. Un-armed, a test boot would copy the developer's real plugin cache
// into the (armed) state home — slow, and coupled to what happens to be installed. Source → a path
// that holds no plugin, so the seed says "no source" (fast, no copy) unless a test aims it at a
// fixture. (The seam never writes into the user's CLI directories — design v3.2 §1 — so there is
// no mirror home to arm; tests/skills-no-user-cli-writes.test.ts proves it against a fake HOME.)
process.env['WICKED_CREW_SKILLS_SOURCE'] = join(base, 'no-plugin-source');

// C5: the seat floor is read from the environment (`isContainerSeatFloor()`, the engine's
// `default_seat_floor()`). Clear an operator's ambient value so the seat readings under test are
// the unset (embedder) default; a test that wants a floor sets it and restores it itself.
delete process.env['WICKED_SEAT_FLOOR'];

// (crew#1128) The memory store (`resolveMemoryDbPath`, estate-mcp-client.ts): an explicit `WICKED_MEMORY_DB` outranks the
// state home, so an operator's exported value would aim the governance evals' memory axis (and every estate spawn) at
// their REAL memory store. Cleared, the ladder resolves into the armed state home (`<state home>/mcp/memory.db`); a test
// that wants an explicit store sets it and restores it itself.
delete process.env['WICKED_MEMORY_DB'];
// The default state home's arm of that ladder is `${WICKED_HOME:-~/.wicked}/memory.db`: an exported WICKED_HOME would aim
// a test that unconfigures the state home at the operator's global store (coord F4 on #1758). Cleared too.
delete process.env['WICKED_HOME'];

// (DES-EDITOR-CONFORMANCE-HOST) An editor-plugin launch under a test server would start crew's real conformance
// runtime (a venv, pip and Chromium in the OS cache). An interpreter named here is "the operator's own", which crew
// never provisions for; a test of the provisioning hook drives it with its own environment.
process.env['WICKED_EDITOR_CONFORMANCE_PYTHON'] = join(base, 'no-conformance-python');
