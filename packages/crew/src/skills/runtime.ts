/**
 * The skills seam as the daemon holds it: ONE store over `<state home>/skills` + the one thing the
 * daemon derives from it — the engine env (`WICKED_SKILLS_SNAPSHOT`).
 *
 * `apply()` is called at boot (`createServer`), after the root passed the fence (root-fence.ts):
 * seed from the live plugin when the root is empty, publish a first snapshot when none exists,
 * export the resolved snapshot path. There is NO skills setting to re-apply on `PUT /settings` —
 * the root is `<state home>/skills`, full stop (design v3.1 §1 one storage root; v3.2 §1 never a
 * user CLI directory; codex round 5 on #480 retired `skills_root` and `WICKED_CREW_SKILLS_ROOT`:
 * a configurable root let seeding write into `~/.codex/skills`). `apply` never throws — but it does
 * NOT fail open either. The degradation ladder (design v3 §3; codex review of #480) distinguishes
 * three outcomes:
 *
 *   published      `current` verified → `WICKED_SKILLS_SNAPSHOT=<resolved snapshot>`.
 *   fallback       ABSENT configuration — no wicked-garden installed, nothing to seed from. The ONE
 *                  case the engine input is restored to the value this process booted with (an
 *                  operator export or the test harness's arming survives; unset when there was
 *                  none): the engine's own ladder falls back to the live installed cache and logs
 *                  `skills.fallback`. Finding `skills.fallback` (warning). The log line says which
 *                  of the two happened — "restored to <value>" or "left unset" — never one for the
 *                  other (Copilot on #480).
 *   blocked        the FIRST publish is blocked (a defective catalog: a reference that ESCAPES the
 *                  plugin root, a missing required skill, a missing plugin catalog, a file outside
 *                  the bundle closure, a baseline env that could not be provisioned — a reference
 *                  whose target is merely MISSING is a warning and publishes, design v3.4 §1).
 *                  There is no snapshot to offer and the live cache is NOT a
 *                  substitute — the engine input is pointed at a path that does not exist
 *                  (`<root>/refused/skills.blocked`), which the engine treats as an invalid explicit
 *                  path: every launch fails loudly naming it until the operator fixes the catalog
 *                  and publishes. Finding `skills.blocked` (error).
 *   config-error   an INVALID configuration — a corrupt manifest, a `current` link that fails
 *                  verification, a root that is not the directory the store bound. Same refusal path
 *                  (`<root>/refused/skills.config`), same loud launch failure: recorded disablement
 *                  is never bypassed by "restoring" the live cache. Finding `skills.config` (error).
 *
 * Orthogonal to the ladder, one persistent WARNING (design v3.6, #490): finding `skills.source` is
 * present while the CURRENT baseline was captured from the installer-managed copy
 * (`source.kind: 'installer-copy'` — plugin-source.ts tier 3): the daemon works on an installer-only
 * machine, but that copy receives no marketplace updates until the plugin is registered with Claude
 * Code. It is judged live from the manifest on every `health()` read, so it appears with the seed
 * and disappears with the first refresh from the marketplace cache (a byte-identical refresh
 * re-records the provenance too). That read FAILS CLOSED (codex on #491): a manifest that cannot be
 * read now is reported as `config-error` with a `skills.manifest` error finding naming the cause —
 * never the stale outcome the ladder recorded at boot. A read never touches the engine input.
 *
 * A second orthogonal WARNING (F-083): finding `skills.stale-rules` is present while the CURRENT
 * generation was published under other portability rules than this daemon runs (an older
 * publisher — every pre-0.7.31 snapshot records no rules identity at all). The generation is
 * accepted and exported unchanged (`state: published`); the finding names the rows that derive
 * differently today (up to five, the count carries the rest) and the remedy — a re-publish, which
 * records the running identity, re-lays the copilot view, rewrites the rows and clears it. A rule
 * change is not tampering: before this, the store's row cross-check refused such a generation
 * outright, and the 0.7.29 → 0.7.30 upgrade left every seat without skills until an operator
 * re-published. It is judged where the generation is verified (`afterPublish`: boot and every
 * publish), never re-judged on a read — staleness changes only with a publish or an upgrade.
 *
 * What the engine is handed is EXACTLY ONE variable, `WICKED_SKILLS_SNAPSHOT` = the absolute REAL
 * path of `snapshots/<gen>` (v3.1 §2, v3.4 §2); `WICKED_SKILLS_CURRENT` is withdrawn and never set,
 * and `WICKED_CREW_STATE_HOME` is RETIRED as an engine input (v3.4 §2): core derives the state home
 * it fences from the snapshot path's fixed layout (`<state home>/skills/snapshots/<gen>` — parent
 * `snapshots`, grandparent `skills`, else a config error naming the path). Because the root IS
 * `<state home>/skills` (asserted at boot, identity-checked on every operation), that layout holds
 * by construction. The canonical state home is still REPORTED (`health().stateHome`) for humans.
 *
 * NOTHING here writes into the user's own CLI directories (design v3.2 §1): the v3 additive
 * mirror into the user's codex/pi/copilot/opencode skill dirs is withdrawn, and with it the
 * `skills_mirror` setting. Skills reach non-Claude workers only through the per-launch delivery
 * core performs from the snapshot (the generated `views/copilot/` for copilot, `--skill` lists for
 * pi); a CLI without a lever runs without wicked skills — never through a side channel into the
 * user's home.
 *
 * `health()` is the last outcome, surfaced read-only on `GET /diagnostics` (`skills`).
 */

import { join } from 'node:path';

import type { LaunchNotice } from '../core/adapter.js';
import type { CoreEvent, SkillManifest, SkillPublishResult } from '../core/types.js';
import { applySkillsSnapshotEnv, BOOT_SKILLS_SNAPSHOT, canonicalCrewStateHome, SKILLS_SNAPSHOT_ENGINE_ENV } from './engine-env.js';
import { applyBaseSkillEnv, BASE_SKILL_REF_ENGINE_ENV, baseSkillPosture, normalizeBaseSkillRef, type BaseSkillConfig, type BaseSkillPolicy, type BaseSkillPosture } from './base-skill.js';
import { compareSemver, GARDEN_INSTALL_COMMAND, GARDEN_NOT_PUBLISHED, GARDEN_UPDATE_COMMAND, gardenMeetsMinimum, parseSemver, REQUIRED_GARDEN_VERSION, SKILLS_SOURCE_ENV, type PluginSource } from './plugin-source.js';
import type { InstalledPluginState } from './installed.js';
import { REFUSED_DIRNAME } from './root-names.js';
import { SkillsSourceUnavailableError, type CurrentSnapshot, type SkillsStore } from './store.js';
import { budgetPacer, type Pacer } from './tree.js';
import { scrubHomePaths } from '../api/ui-text.js';

/**
 * The seed source named for the boot log by what it IS (Copilot on #480: the line used to hard-code
 * "the installed wicked-garden plugin" although an explicit `WICKED_CREW_SKILLS_SOURCE` checkout or
 * directory seeds just as well): its kind, its path and the plugin version it declares — so an
 * operator debugging which bytes were seeded reads the actual root, never an assumption.
 */
function describeSeedSource(source: PluginSource): string {
  const what =
    source.kind === 'claude-plugin-cache'
      ? 'the installed wicked-garden plugin (Claude plugin cache)'
      : source.kind === 'npm-global'
        ? 'the npm-installed wicked-garden package'
        : source.kind === 'codex-plugin-cache'
          ? 'the installed wicked-garden plugin (Codex plugin cache)'
          : source.kind === 'installer-copy'
            ? 'the installer-managed wicked-garden copy (plugins/wicked-garden — used when no usable Claude marketplace cache exists)'
            : source.kind === 'checkout'
              ? `a wicked-garden git checkout (an explicit plugin root — ${SKILLS_SOURCE_ENV} or the configured source)`
              : `a plugin directory (an explicit plugin root — ${SKILLS_SOURCE_ENV} or the configured source)`;
  return `${what} at ${source.path}, plugin version ${source.plugin_version}, source kind ${source.kind}`;
}

/**
 * The persistent `skills.source` WARNING (design v3.6): the CURRENT baseline was captured from the
 * installer-managed copy (`source.kind: 'installer-copy'`) — the daemon works, but that copy receives
 * no marketplace updates until the plugin is registered with Claude Code. Judged LIVE from the
 * manifest, never frozen at publish: a refresh from the marketplace cache re-keys the current
 * baseline WITHOUT a publish, and the warning must follow the baseline. `null` when the manifest
 * baseline. `health()` reads the manifest and fails closed when it cannot.
 */
function sourceFinding(m: SkillManifest): SkillsHealthFinding | null {
  const current = m.baselines[m.baseline];
  if (current === undefined || current.source.kind !== 'installer-copy') return null;
  return {
    kind: 'skills.source',
    severity: 'warning',
    message: `seeded from the installer copy at ${current.source.path}; register the plugin with Claude Code (marketplace) to receive marketplace updates`,
  };
}

/**
 * crew#753: the blocking `skills.garden` finding — found vs required, and the one install command.
 * `found` is the version and where it is.
 */
export function gardenTooOldFinding(found: { version: string; path: string }, what: string): SkillsHealthFinding {
  return {
    kind: 'skills.garden',
    severity: 'error',
    message: `wicked-garden ${found.version} (${what} at ${found.path}) is older than the required ${REQUIRED_GARDEN_VERSION}, so it is not used and every launch and onboarding is refused — install wicked-garden >= ${REQUIRED_GARDEN_VERSION} (\`${GARDEN_INSTALL_COMMAND}\`), then POST /skills/refresh-baseline and POST /skills/publish (or restart the daemon)`,
  };
}

/**
 * crew#1447: the blocking `skills.garden` finding for a PUBLISHED generation built from a garden older
 * than the floor. A user who upgrades crew alone keeps the generation an older crew published (the
 * boot ladder only re-verifies a published root), so the scripts this crew calls from the floor's
 * garden were missing without a word. `installed` is the garden discovery finds now, when it meets
 * the floor but was not published (`note` says why the boot refresh did not publish it).
 */
export function publishedGardenTooOldFinding(
  published: { gen: number; version: string },
  floor: string,
  installed: { version: string; note: string | null } | null,
): SkillsHealthFinding {
  const remedy =
    installed === null
      ? `update it: \`${GARDEN_UPDATE_COMMAND}\` (or \`${GARDEN_INSTALL_COMMAND}\`), then restart \`wicked-crew serve\``
      : `wicked-garden ${installed.version} ${GARDEN_NOT_PUBLISHED}${installed.note === null ? '' : ` (${installed.note})`}: POST /skills/refresh-baseline (resolve any conflict it reports) then POST /skills/publish, each with {expectedRevision}`;
  return {
    kind: 'skills.garden',
    severity: 'error',
    message: `the published skills (generation ${published.gen}) come from wicked-garden ${published.version}, older than the required ${floor}: scripts this crew calls are missing, so launches and onboarding are held — ${remedy}`,
  };
}

/** How many drifted rows the `skills.stale-rules` message names — the count carries the rest. */
const STALE_RULES_NAMED_ROWS = 5;

/**
 * The `skills.stale-rules` WARNING (F-083): the current generation was published under OTHER
 * portability rules than the ones this daemon runs — an older publisher (every pre-0.7.31 snapshot
 * records no identity), or a rule table that moved since — so its rows may derive differently today
 * without a byte having changed. The generation is ACCEPTED and stays the engine input; the message
 * names the rows that now derive differently (up to `STALE_RULES_NAMED_ROWS`), states that every
 * seat is still admitted and served by the RECORDED rows (review M1 — the engine reads the snapshot,
 * never crew's re-derivation), whether the editor manifest was re-derived (review M2), and the
 * remedy: a re-publish, which records the running identity and clears the finding. `null` when the
 * identities agree (a generation this daemon — or one with the same rules — published).
 */
function staleRulesFinding(current: CurrentSnapshot, rederived: { moved: number } | null): SkillsHealthFinding | null {
  if (!current.rules.stale) return null;
  const { recorded, running } = current.rules;
  const was = recorded === null ? 'an unrecorded portability rules version (a publisher before 0.7.31)' : `portability rules v${recorded.version} (${recorded.sha256.slice(0, 12)})`;
  const named = current.drift
    .slice(0, STALE_RULES_NAMED_ROWS)
    .map((d) => `${d.name} (portable ${String(d.recorded.portable)} → ${String(d.derived.portable)}${d.derived.reasons.length === 0 ? '' : `: ${d.derived.reasons.join(', ')}`})`)
    .join(', ');
  const rest = current.drift.length > STALE_RULES_NAMED_ROWS ? ` (+${current.drift.length - STALE_RULES_NAMED_ROWS} more)` : '';
  const rows = current.drift.length === 0 ? 'every row derives the same under the current rules' : `${current.drift.length} row(s) now derive differently: ${named}${rest}`;
  // The seat consequence, said where the operator reads it (review M1): the engine admits and
  // delivers by the snapshot's RECORDED rows — the drift above is what a re-publish WOULD record,
  // not what seats get today. The reverse direction is called out by name: a row recorded portable
  // that now derives non-portable is still handed to every non-Claude seat until the re-publish.
  const seats =
    'every seat is still admitted and served by the RECORDED rows until a re-publish (a row listed false → true stays Claude-only; a row listed true → false is still delivered to non-Claude seats)';
  const reversed = current.drift.filter((d) => d.recorded.portable && !d.derived.portable);
  const reversedNote =
    reversed.length === 0
      ? ''
      : `; ${reversed.length} recorded-portable row(s) now derive NON-portable and are STILL delivered to non-Claude seats: ${reversed
          .slice(0, STALE_RULES_NAMED_ROWS)
          .map((d) => d.name)
          .join(', ')}${reversed.length > STALE_RULES_NAMED_ROWS ? ` (+${reversed.length - STALE_RULES_NAMED_ROWS} more)` : ''}`;
  const editor =
    rederived === null
      ? 'the editor manifest (GET /skills rows) could not be re-derived under the current rules (see the log)'
      : `the editor manifest (GET /skills rows) is re-derived under the current rules (${rederived.moved} row(s) moved)`;
  return {
    kind: 'skills.stale-rules',
    severity: 'warning',
    message: `generation ${current.gen} was published under ${was}; the daemon runs v${running.version} (${running.sha256.slice(0, 12)}) — ${rows}; ${seats}${reversedNote}; ${editor}; re-publish (POST /skills/publish) to refresh the copilot view and the snapshot rows under the current rules — until then the generation is accepted as published and stays the engine input`,
  };
}

/** The refusal sentinel directory name — from the ONE table of root names (design v3.5 §2); re-exported for the tests. */
export { REFUSED_DIRNAME };

/** `publishing` (crew#1145): the daemon serves while the boot ladder (seed, verify or publish, export)
 *  runs in the background; launches wait for it (`CoreAdapter.setLaunchGate`) and the Nerve Center's
 *  skills row says "publishing". It ends in one of the other states. */
export type SkillsHealthState = 'published' | 'fallback' | 'blocked' | 'config-error' | 'disabled' | 'publishing';

/** `skills.stale-rules` (F-083) is emitted ahead of its `wicked-crew-api-types` declaration — the next api-types cut adds it to `DiagnosticsSkillsFinding.kind`. */
/** `skills.base-skill` (crew#554 / DES-L4 PR-⑧): the configured base skill is not in the published generation — an ERROR (the engine refuses launches at intake; `'require'` is the only policy). */
/** `skills.garden` (crew#753): the installed wicked-garden found at seed is older than {@link REQUIRED_GARDEN_VERSION} — an ERROR; launches and onboarding are refused until a newer garden is installed. */
/** `skills.publish-warning` (F-E2E-002): one per warning the publish of the CURRENT generation landed with (a broken reference the skill's author owns) — published as found, reported here so the warnings are not only in the daemon log. */
export type SkillsHealthFindingKind = 'skills.fallback' | 'skills.blocked' | 'skills.config' | 'skills.source' | 'skills.manifest' | 'skills.stale-rules' | 'skills.base-skill' | 'skills.phase-skill' | 'skills.garden' | 'skills.publish-warning' | 'skills.installed-ahead' | 'skills.publishing';

export interface SkillsHealthFinding {
  kind: SkillsHealthFindingKind;
  severity: 'info' | 'warning' | 'error';
  message: string;
}

/** The seam's last outcome — what `GET /diagnostics` reports as `skills`. */
export interface SkillsHealth {
  state: SkillsHealthState;
  /** The skills root (`<state home>/skills`), or `null` when the daemon booted without the seam. */
  root: string | null;
  /** The verified published snapshot, or `null`. */
  current: { gen: number; path: string } | null;
  /** What `WICKED_SKILLS_SNAPSHOT` is exported as right now (`null` = unset / boot value). */
  engineInput: string | null;
  /** The canonical daemon state home — reported for HUMANS (`GET /diagnostics`); NOT an engine input
   *  (v3.4 §2: core reads only `WICKED_SKILLS_SNAPSHOT` and derives the state home from its layout).
   *  `null` when `disabled`. */
  stateHome: string | null;
  findings: SkillsHealthFinding[];
  /** The BASE skill posture (crew#554 / core#468): the role-keyed discipline skill the engine is
   *  handed as `WICKED_BASE_SKILL_REF` for the next launch, judged against `current` — or `null`
   *  when the setting is off (`baseSkillRef: ""`) or the seam is `disabled`. Its finding (when the
   *  generation lacks the skill) also rides `findings`. Additive. */
  baseSkill: BaseSkillPosture | null;
}

/** The `skills` block a daemon booted WITHOUT the seam reports. */
export function disabledSkillsHealth(): SkillsHealth {
  return { state: 'disabled', root: null, current: null, engineInput: null, stateHome: null, findings: [], baseSkill: null };
}

/**
 * The path the engine input is pointed at when the daemon has NO valid snapshot to offer and must
 * not fall back: it does not exist, so the engine's "explicit path invalid → launch fails loudly"
 * rung fires, and the path itself names why (`…/refused/skills.blocked`).
 */
export function refusalPath(root: string, kind: 'skills.blocked' | 'skills.config' | 'skills.garden' | 'skills.publishing'): string {
  return join(root, REFUSED_DIRNAME, kind);
}

/** crew#1149: the one finding reported while the boot ladder is still publishing (instead of a base-skill error the ladder has not yet judged). */
const PUBLISHING_FINDING: SkillsHealthFinding = {
  kind: 'skills.publishing',
  severity: 'info',
  message: 'Skills are still publishing; launches wait until they land.',
};

/** Is `path` the `refused/skills.publishing` placeholder the engine input holds while the ladder runs (either separator)? */
export function isPublishingPlaceholder(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter((p) => p !== '');
  return parts.length >= 2 && parts[parts.length - 1] === 'skills.publishing' && parts[parts.length - 2] === REFUSED_DIRNAME;
}

export interface SkillsRuntimeOptions {
  store: SkillsStore;
  log: (message: string) => void;
  /** The `WICKED_SKILLS_SNAPSHOT` this process BOOTED with (default: the real one, `BOOT_SKILLS_SNAPSHOT`); tests inject `''` / `undefined`. */
  bootSnapshot?: string | undefined;
  /** crew#874: how long one installed-plugin probe (a bundle read + hash) is reused by `health()` (default 60 s). */
  installedTtlMs?: number;
  /** crew#1021: maximum wait for a fresh probe; a timeout serves the last value (default 5 s). */
  installedTimeoutMs?: number;
  /** Clock for that cache (tests). */
  nowMs?: () => number;
  /**
   * crew#1447: the oldest garden a PUBLISHED generation may come from, or `null` to judge none. Default:
   * {@link REQUIRED_GARDEN_VERSION} when the store discovers its garden automatically and no
   * `WICKED_CREW_SKILLS_SOURCE` is set — an explicit or injected source is deliberate and is not
   * judged, the same rule discovery applies (crew#753).
   */
  gardenFloor?: string | null;
}

/** crew#874: the env switch for the boot auto-refresh — ON unless set to `0` / `false` / `off`. */
export const SKILLS_AUTO_REFRESH_ENV = 'WICKED_CREW_SKILLS_AUTO_REFRESH';

/** What `autoRefreshOnBoot` did (crew#874), for the boot log and tests. */
export type AutoRefreshOutcome =
  | { action: 'none'; reason: string }
  | { action: 'skipped'; reason: string }
  | { action: 'published'; gen: number; from: string | null; to: string }
  | { action: 'failed'; reason: string };

/** `installed X is ahead of / behind / differs from` — a SemVer comparison when both parse. */
function versionRelation(installed: string, published: string | null): 'ahead of' | 'behind' | 'different from' {
  if (published === null || parseSemver(installed) === null || parseSemver(published) === null) return 'different from';
  const c = compareSemver(installed, published);
  return c > 0 ? 'ahead of' : c < 0 ? 'behind' : 'different from';
}

export class SkillsRuntime {
  readonly store: SkillsStore;
  private readonly log: (message: string) => void;
  private readonly bootSnapshot: string | undefined;
  private lastHealth: SkillsHealth = disabledSkillsHealth();
  /** The base skill setting (crew#554) — `null` until `configureBaseSkill` runs (boot reads settings.json first). */
  private baseSkillConfig: BaseSkillConfig | null = null;
  private lastBaseSkill: BaseSkillPosture | null = null;
  /** The last `skills.base-skill` message logged — the seam says a finding once per change, not per re-export. */
  private lastBaseSkillLogged: string | null = null;
  /**
   * F-E2E-002: the warnings the publish that minted generation `gen` landed with, as diagnostics
   * findings. Reported while `current` IS that generation (a later publish mints another gen and
   * answers its own). Held in memory: a restart re-verifies `current` but does not re-scan it, so
   * after a restart the warnings are back to the log line of the publish that found them.
   */
  private publishWarnings: { gen: number; findings: SkillsHealthFinding[] } | null = null;
  /** crew#874: the last installed-plugin probe and when it ran (a bundle hash is not free; `health()` runs per diagnostics read). */
  private installedProbe: { at: number; state: InstalledPluginState | null } | null = null;
  private readonly installedTtlMs: number;
  private readonly installedTimeoutMs: number;
  private installedInFlight: Promise<InstalledPluginState | null> | null = null;
  private readonly nowMs: () => number;
  /** crew#874: why the boot auto-refresh did not run (said in the finding), or `null`. */
  private autoRefreshNote: string | null = null;
  /** crew#874: the published generation's `gardenSource`, keyed by its path (immutable per generation). */
  private publishedGardenCache: { path: string; garden: { plugin_version: string; baseline: string } | null } | null = null;
  /** crew#1145: the boot ladder (`apply` then `autoRefreshOnBoot`); settled at once until `startBoot` runs it. */
  private bootRun: Promise<void> = Promise.resolve();
  /** crew#1145: the generation the ladder last verified and exported — read for the seams' arm lines without a re-walk. */
  private lastVerified: CurrentSnapshot | null = null;

  /** crew#1447: the floor the published generation is judged against (`null`: not judged). */
  private readonly gardenFloor: string | null;
  /** crew#1447: false while `startBoot`'s ladder (apply, then the auto-refresh) runs: the floor is judged only on what it lands. */
  private ladderLanded = true;
  /** crew#1447: the published generation is held from the engine (below the garden floor); cleared by the next record of a ladder outcome. */
  private gardenHold = false;

  constructor(opts: SkillsRuntimeOptions) {
    this.store = opts.store;
    this.log = opts.log;
    // An explicit source is judged first, and a store that cannot say it discovers live (a partial
    // test double) is not judged.
    const explicit = (process.env[SKILLS_SOURCE_ENV] ?? '') !== '';
    const live = !explicit && typeof opts.store.discoversLive === 'function' && opts.store.discoversLive();
    this.gardenFloor = 'gardenFloor' in opts ? opts.gardenFloor ?? null : live ? REQUIRED_GARDEN_VERSION : null;
    this.bootSnapshot = 'bootSnapshot' in opts ? opts.bootSnapshot : BOOT_SKILLS_SNAPSHOT;
    this.installedTtlMs = opts.installedTtlMs ?? 60_000;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.installedTimeoutMs = opts.installedTimeoutMs ?? 5_000;
    void this.probeInstalled(); // crew#1021: first probe starts in the background, never in a GET
  }

  /** crew#1021: request reads serve the last probe and schedule stale work off the request path. */
  installed(): InstalledPluginState | null {
    if (this.installedInFlight === null && (this.installedProbe === null || this.nowMs() - this.installedProbe.at >= this.installedTtlMs)) void this.probeInstalled();
    return this.installedProbe?.state ?? null;
  }

  /**
   * crew#1021: a fresh caller waits for any pre-call probe, then starts (or joins) a newer one.
   * One deadline covers both waits; after it expires no follow-up probe is started for that caller.
   * A timed-out probe may still land later; reads serve the last completed reading until then.
   */
  async refreshInstalled(opts: { fresh?: boolean } = {}): Promise<InstalledPluginState | null> {
    const prior = this.installedInFlight;
    let expired = false;
    const reading = async (): Promise<InstalledPluginState | null> => {
      if (opts.fresh === true && prior !== null) await prior;
      return expired ? this.installedProbe?.state ?? null : this.probeInstalled();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reading(),
        new Promise<InstalledPluginState | null>((resolve) => {
          timer = setTimeout(() => {
            expired = true;
            resolve(this.installedProbe?.state ?? null);
          }, this.installedTimeoutMs);
          timer.unref(); // crew#1021: a bounded wait must not keep a CLI/test process alive.
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Background callers share one probe and need no deadline timer. */
  private probeInstalled(): Promise<InstalledPluginState | null> {
    if (this.installedInFlight === null) {
      // NOT unref'd (crew#1041): this deferral is the probe's first step, and an unref'd immediate never
      // fires when nothing else holds the loop — at first boot, before the server listens, the daemon's
      // `await refreshInstalled()` then drained the loop and the process exited 0 mid-boot. An immediate
      // runs on the next turn, so it keeps nothing alive for long; the deadline timer above may stay
      // unref'd because, once started, the probe's own I/O holds the loop.
      this.installedInFlight = new Promise<void>((resolve) => { setImmediate(resolve); })
        .then(() => this.store.installedStateAsync())
        .catch(() => null)
        .then((state) => {
          this.installedProbe = { at: this.nowMs(), state };
          this.installedInFlight = null;
          return state;
        });
    }
    return this.installedInFlight;
  }

  /**
   * crew#1447: the published generation the engine is handed was built from a garden older than the
   * floor — the blocking `skills.garden` finding (so the crew#753 gates hold launches and onboarding
   * with 422 `garden_required`, and `/health` and the Nerve Center say it with the command), or `null`.
   * Judged on the generation's own `snapshot.json` (cached per path), so a publish from a newer garden
   * clears it. An unreadable or unparsable version is not judged here (the generation's own
   * verification owns that).
   */
  publishedGardenFinding(): SkillsHealthFinding | null {
    const floor = this.gardenFloor;
    const current = this.lastHealth.state === 'published' ? this.lastHealth.current : null;
    // While the boot ladder runs, an installed garden may be on its way to a publish: say nothing yet.
    if (floor === null || current === null || !this.ladderLanded) return null;
    const garden = this.publishedGarden(current.path);
    if (garden === null || parseSemver(garden.plugin_version) === null || gardenMeetsMinimum(garden.plugin_version, floor)) return null;
    const installed = this.installed();
    const usable =
      installed !== null && installed.baseline !== null && installed.baseline !== garden.baseline && gardenMeetsMinimum(installed.source.plugin_version, floor)
        ? { version: installed.source.plugin_version, note: this.autoRefreshNote }
        : null;
    return publishedGardenTooOldFinding({ gen: current.gen, version: garden.plugin_version }, floor, usable);
  }

  /**
   * crew#1447: below the floor, hold EVERY launch where the engine reads its input, not only the routes
   * that consult the finding (a campaign or a bus launch calls the engine directly): the engine input
   * becomes the `skills.garden` refusal path, the same one an older garden met at first seed (crew#753).
   * The generation stays published and reported; the next export of a generation (a publish) re-judges.
   * Called when the boot ladder lands (also by the daemon's inline boot) and after every later
   * export. Says it in the log. Answers the finding, or `null` when nothing is held.
   */
  holdBelowGardenFloor(): SkillsHealthFinding | null {
    const finding = this.publishedGardenFinding();
    if (finding === null) return null;
    const refusal = refusalPath(this.store.root, 'skills.garden');
    applySkillsSnapshotEnv(refusal);
    this.store.live.exported(null);
    this.lastHealth = { ...this.lastHealth, engineInput: refusal };
    this.gardenHold = true;
    // What the engine is handed changed: the base skill is judged against nothing handed (codex r2).
    this.refreshBaseSkill();
    this.log(`[skills] skills.garden: ${finding.message}; ${SKILLS_SNAPSHOT_ENGINE_ENV}=${refusal}`);
    return finding;
  }

  /**
   * crew#874: the installed wicked-garden is not the one the published generation was built from.
   * Every governed run then executes the OLDER garden's skills and scripts while the operator
   * believes the upgrade landed — and nothing on diagnostics or the launch said so. Compared by
   * CONTENT HASH (`installed.baseline` vs `manifest.baseline`, the identity `refresh-baseline`
   * decides on), named by version. `null` when they agree, when nothing is published, or when the
   * installed bundle cannot be read (that comparison is `GET /skills`' `installed.unreadable`).
   */
  installedAheadFinding(opts: { fresh: true }): Promise<SkillsHealthFinding | null>;
  installedAheadFinding(opts?: { fresh?: false }): SkillsHealthFinding | null;
  installedAheadFinding(opts: { fresh?: boolean } = {}): SkillsHealthFinding | null | Promise<SkillsHealthFinding | null> {
    // The launch already uses this generation. A publish during the fresh probe must not
    // replace its comparison baseline (or remove its warning by catching up to the install).
    const current = this.lastHealth.state === 'published' ? this.lastHealth.current : null;
    const published = current === null ? null : { gen: current.gen, garden: this.publishedGarden(current.path) };
    if (opts.fresh === true) return this.refreshInstalled({ fresh: true }).then((state) => this.findingForInstalled(state, published));
    return this.findingForInstalled(this.installed(), published);
  }

  private findingForInstalled(
    installed: InstalledPluginState | null,
    published: { gen: number; garden: { plugin_version: string; baseline: string } | null } | null,
  ): SkillsHealthFinding | null {
    // The generation the engine is HANDED (its own snapshot.json), never the editable catalog: a
    // refresh that landed without a publish moves the catalog, not what runs execute (codex r1).
    if (published === null || published.garden === null) return null;
    if (installed === null || installed.baseline === null || installed.baseline === published.garden.baseline) return null;
    const relation = versionRelation(installed.source.plugin_version, published.garden.plugin_version);
    const note = this.autoRefreshNote === null ? '' : ` (not refreshed automatically: ${this.autoRefreshNote})`;
    return {
      kind: 'skills.installed-ahead',
      severity: 'warning',
      message:
        `installed wicked-garden ${installed.source.plugin_version} is ${relation} the published generation ` +
        `${published.gen} (built from ${published.garden.plugin_version}) — runs use the published generation's skills and scripts, not the installed ones; ` +
        `POST /skills/refresh-baseline then /skills/publish (each with {expectedRevision})${note}`,
    };
  }

  /** `snapshot.json` `gardenSource` of the generation at `path`, read once per path. Never throws. */
  private publishedGarden(path: string): { plugin_version: string; baseline: string } | null {
    if (this.publishedGardenCache?.path === path) return this.publishedGardenCache.garden;
    let garden: { plugin_version: string; baseline: string } | null;
    try {
      garden = this.store.snapshotGardenSourceOf(path);
    } catch {
      garden = null;
    }
    this.publishedGardenCache = { path, garden };
    return garden;
  }

  /**
   * crew#1145: run the boot ladder — `apply`, then `autoRefreshOnBoot` — WITHOUT holding the daemon's
   * listen. A warm boot spent 50 s here on the rig (the walk and hash of the current generation)
   * before the port opened. From this call until the ladder lands, `health()` reports `publishing`;
   * the daemon's launch gate and the `/skills` routes wait on {@link bootSettled}, so no launch reads
   * the engine input before the ladder decided it. Never rejects. `onSettled` gets the outcome and
   * the ladder's wall time, for the boot log.
   */
  startBoot(onSettled?: (health: SkillsHealth, ms: number) => void): Promise<void> {
    // Launches crew hands the engine wait at the gate; a launch the engine takes on its own (a
    // `wicked.crew.run.requested` on the bus, consumed inside the engine) does not. Until the ladder
    // decides, such a launch is refused loudly by a path that names why — never run against the
    // boot value or the live-plugin fallback the ladder may be about to refuse.
    const refusal = refusalPath(this.store.root, 'skills.publishing');
    applySkillsSnapshotEnv(refusal);
    this.lastHealth = {
      state: 'publishing',
      root: this.store.root,
      current: null,
      engineInput: refusal,
      stateHome: canonicalCrewStateHome(),
      findings: [],
      baseSkill: null,
    };
    const started = performance.now();
    this.ladderLanded = false;
    this.bootRun = (async () => {
      try {
        await this.apply();
        await this.autoRefreshOnBoot();
        // crew#1447: an upgrade of crew alone keeps the generation an older crew published; judge
        // what the ladder landed, hold the engine input and say it once.
        this.ladderLanded = true;
        this.holdBelowGardenFloor();
      } catch (err) {
        // Both never throw by contract; a defect here must still leave a state that refuses launches loudly.
        this.ladderLanded = true;
        this.recordConfigError(err);
      }
      onSettled?.(this.health(), Math.round(performance.now() - started));
    })();
    return this.bootRun;
  }

  /** crew#1145: settles once the boot ladder has landed (at once when it ran inline, or never started). */
  bootSettled(): Promise<void> {
    return this.bootRun;
  }

  /** A read-only picker can defer its list without holding up unrelated status.
   * Actual launches still await bootSettled and validate the published snapshot. */
  get preparingGuides(): boolean {
    return !this.ladderLanded || this.store.isPublishing();
  }

  /**
   * crew#1145: does the generation the ladder last verified and EXPORTED hold skill `name`? Its
   * metadata only, no re-walk — for the interactive seams' one arm-time log line, which used to walk
   * the whole generation per seam on the boot path. Launch admission keeps {@link holdsSkill}.
   */
  exportedHolds(name: string): boolean {
    if (this.lastHealth.state !== 'published' || this.lastVerified === null || this.gardenHold) return false;
    try {
      return this.store.snapshotSkillsOf(this.lastVerified)?.skills.includes(name) ?? false;
    } catch {
      return false;
    }
  }

  /**
   * crew#874: at boot, when the installed garden differs from the baseline AND the catalog holds no
   * operator change (`store.pristine()`), refresh the baseline and publish — what the operator would
   * do by hand after every garden upgrade, and the step whose omission ran the rig on garden 12.39.
   * Anything user-edited, a refresh that does not come back clean, or a blocked publish leaves the
   * current generation in place and is said in the `skills.installed-ahead` finding. Off with
   * `WICKED_CREW_SKILLS_AUTO_REFRESH=0`. With auto-refresh off, the installed-ahead finding
   * appears once the background constructor probe lands (crew#1021). Never throws.
   */
  async autoRefreshOnBoot(env: NodeJS.ProcessEnv = process.env): Promise<AutoRefreshOutcome> {
    const outcome = await this.autoRefreshInner(env);
    this.autoRefreshNote = outcome.action === 'skipped' || outcome.action === 'failed' ? outcome.reason : null;
    if (outcome.action === 'published') this.log(`[skills] skills.auto-refresh: installed wicked-garden ${outcome.to} published as generation ${outcome.gen} (baseline was ${outcome.from ?? 'unrecorded'}; nothing was user-edited)`);
    else if (outcome.action !== 'none') this.log(`[skills] skills.auto-refresh ${outcome.action}: ${outcome.reason}`);
    return outcome;
  }

  private async autoRefreshInner(env: NodeJS.ProcessEnv): Promise<AutoRefreshOutcome> {
    try {
      if (this.lastHealth.state !== 'published' || this.lastHealth.current === null) return { action: 'none', reason: `skills state is ${this.lastHealth.state}` };
      const published = this.publishedGarden(this.lastHealth.current.path);
      const installed = await this.refreshInstalled({ fresh: true });
      if (installed === null || installed.baseline === null || published === null || installed.baseline === published.baseline) {
        return { action: 'none', reason: 'the installed plugin is the one the published generation was built from' };
      }
      const flag = (env[SKILLS_AUTO_REFRESH_ENV] ?? '').trim().toLowerCase();
      if (flag === '0' || flag === 'false' || flag === 'off') return { action: 'skipped', reason: `${SKILLS_AUTO_REFRESH_ENV}=${flag}` };
      const pristine = this.store.pristine();
      if (!pristine.pristine) return { action: 'skipped', reason: `the catalog holds operator changes (${pristine.reason}) — refresh and publish by hand to merge them` };
      const from = published.plugin_version;
      const refreshed = this.store.refreshBaseline(this.store.manifest().revision);
      if (refreshed.verdict === 'blocked' || refreshed.conflicts.length > 0 || refreshed.kept.length > 0) {
        return { action: 'failed', reason: `refresh-baseline came back ${refreshed.verdict} (${refreshed.conflicts.length} conflict(s), ${refreshed.kept.length} kept) — nothing published` };
      }
      this.refreshBaseSkill();
      const outcomeOf = await this.store.publish(refreshed.revision, async (result, pacer) => {
        if (result.snapshot !== null && result.unchanged !== true) {
          this.notePublished(result);
          await this.afterPublishPaced(pacer);
        }
      });
      if (outcomeOf.verdict === 'blocked' || outcomeOf.snapshot === null) {
        return { action: 'failed', reason: `the baseline was refreshed but the publish was blocked: ${outcomeOf.findings.filter((f) => f.severity === 'blocking').map((f) => `${f.kind}: ${f.evidence}`).join('; ')} — the previous generation stays current` };
      }
      await this.refreshInstalled({ fresh: true });
      return { action: 'published', gen: outcomeOf.snapshot.gen, from, to: refreshed.plugin_version };
    } catch (err) {
      return { action: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Take the base skill setting (crew#554 — `SystemSettings.baseSkillRef` / `baseSkillPolicy`) and
   * apply it NOW: at boot (before `apply`, so the ladder's outcome re-judges it) and on every
   * `PUT /settings` that changes it. `baseSkillRef: ""` (or blank) is OFF — the engine variable is
   * deleted. Answers the posture applied.
   */
  configureBaseSkill(settings: { baseSkillRef?: string | undefined; baseSkillPolicy?: BaseSkillPolicy | undefined }): BaseSkillPosture | null {
    this.baseSkillConfig = { ref: normalizeBaseSkillRef(settings.baseSkillRef), policy: settings.baseSkillPolicy ?? 'require' };
    return this.refreshBaseSkill();
  }

  /** The base skill posture the engine is handed right now — `null` when off or unconfigured. */
  baseSkill(): BaseSkillPosture | null {
    return this.lastBaseSkill;
  }

  /**
   * crew#1149: the base skill posture as REPORTED. While the ladder is still publishing nothing is
   * published to judge against, so the posture's "not handed" finding would tell the user to install
   * what they have; it is withheld (launches wait anyway) and {@link publishingFinding} says why.
   */
  reportedBaseSkill(): BaseSkillPosture | null {
    const posture = this.lastBaseSkill;
    return this.lastHealth.state === 'publishing' && posture !== null ? { ...posture, finding: null } : posture;
  }

  /** The single info finding reported while the ladder is publishing; `null` once it has landed. */
  publishingFinding(): SkillsHealthFinding | null {
    return this.lastHealth.state === 'publishing' ? PUBLISHING_FINDING : null;
  }

  /**
   * Re-judge the base skill against the CURRENT published generation and the editor catalog, and
   * export (or delete) `WICKED_BASE_SKILL_REF` accordingly (base-skill.ts). Called by every ladder
   * outcome (`record`), after every publish, after a baseline refresh (the catalog moved, so
   * `inCatalog` did) and on a settings change. Never throws: a generation whose metadata will not
   * re-read counts as "nothing known to be handed" — under `warn` that unsets the variable and
   * warns; under `require` the engine refuses at intake, which is the policy's whole point.
   */
  refreshBaseSkill(verified?: CurrentSnapshot): BaseSkillPosture | null {
    const config = this.baseSkillConfig;
    if (config === null) return null;
    let published: { gen: number; skills: string[] } | null = null;
    if (this.lastHealth.state === 'published' && !this.gardenHold) {
      try {
        // The ladder hands the generation it JUST verified (crew#852): re-verifying it here would
        // walk the whole generation again, synchronously, right after the paced export.
        published = verified === undefined ? this.store.currentSnapshotSkills() : this.store.snapshotSkillsOf(verified);
      } catch {
        published = null;
      }
    }
    const inCatalog = (name: string): boolean => {
      try {
        const entry = this.store.manifest().skills[name];
        return entry !== undefined && entry.enabled;
      } catch {
        return false;
      }
    };
    const posture = baseSkillPosture(config, published, inCatalog);
    applyBaseSkillEnv(posture);
    this.lastBaseSkill = posture;
    const message = posture?.finding?.message ?? null;
    // Say it once per CHANGE, and only once the ladder has run: before `apply` the seam is
    // `disabled` by construction, so a boot-order judgement ("no published snapshot") would log a
    // warning the first ladder outcome contradicts a moment later. The variable is still applied.
    const settled = this.lastHealth.state !== 'disabled' && this.lastHealth.state !== 'publishing';
    if (settled && message !== this.lastBaseSkillLogged) {
      if (message !== null) {
        this.log(`[skills] skills.base-skill: ${message} (${BASE_SKILL_REF_ENGINE_ENV} ${posture?.engineInput === null ? 'unset' : `= ${posture?.engineInput}`})`);
      } else if (this.lastBaseSkillLogged !== null && posture !== null) {
        this.log(`[skills] skills.base-skill: cleared — "${posture.name}" is handed from generation ${posture.gen ?? '?'} (${BASE_SKILL_REF_ENGINE_ENV} = ${posture.name})`);
      }
      this.lastBaseSkillLogged = message;
    }
    return posture;
  }

  /**
   * The seam's last outcome (diagnostics) — plus the live `skills.source` warning when the current
   * baseline is the installer copy (design v3.6). Only a seeded root (`published` / `blocked`) has a
   * current baseline to judge; the other rungs have no manifest, or one their own finding condemns.
   */
  /**
   * Does the PUBLISHED snapshot the engine is handed hold skill `name`? The interactive seams gate
   * their `skill_ref` on this (interactive/draft-skill.ts): the engine refuses a run whose `skill_ref`
   * the snapshot lacks, so a seam must know before it stamps. Answered from the VERIFIED current
   * generation's own rows (`store.currentSnapshotSkills()` — only ENABLED skills are ever published),
   * not from the editor manifest (F-E2E-042 / DES-L6 PR-L6-1 (d)): a skill enabled AFTER the last
   * publish is in the catalog but not in what the engine is handed, and used to be answered `true`
   * here and refused by the engine at unit 1. `false` on every non-published state (fallback,
   * blocked, config-error, disabled) and on an unverifiable or unreadable generation — never a guess.
   */
  holdsSkill(name: string): boolean {
    if (this.lastHealth.state !== 'published' || this.gardenHold) return false;
    try {
      const current = this.store.currentSnapshotSkills();
      return current !== null && current.skills.includes(name);
    } catch {
      return false;
    }
  }

  health(): SkillsHealth {
    const base = this.lastHealth;
    // The base skill posture rides EVERY state (crew#554): under fallback / config-error nothing is
    // known to be handed, which is exactly what the operator must see beside the ladder's finding.
    if (base.state === 'publishing') return this.withBaseSkill({ ...base, findings: [PUBLISHING_FINDING] });
    if (base.state !== 'published' && base.state !== 'blocked') return this.withBaseSkill(base);
    let manifest: SkillManifest;
    try {
      manifest = this.store.manifest();
    } catch (err) {
      // FAIL CLOSED (codex on #491): a manifest that cannot be read NOW is not the outcome the ladder
      // recorded at boot — report `config-error` with the cause instead of that stale state. A read
      // never touches the engine input: whatever is exported stays exported until a restart re-runs
      // the ladder, and the finding says so.
      const cause = err instanceof Error ? err.message : String(err);
      return this.withBaseSkill({
        state: 'config-error',
        root: base.root,
        current: null,
        engineInput: base.engineInput,
        stateHome: base.stateHome,
        findings: [
          {
            kind: 'skills.manifest',
            severity: 'error',
            message: `manifest.json cannot be read: ${cause} — the skills store is unusable (every /skills request fails) until it is fixed; ${SKILLS_SNAPSHOT_ENGINE_ENV} still exports what the last boot or publish set (${base.engineInput ?? 'unset'}) until the daemon restarts`,
          },
        ],
        baseSkill: null,
      });
    }
    const source = sourceFinding(manifest);
    const ahead = this.installedAheadFinding();
    const floor = this.publishedGardenFinding();
    // The floor finding names an installed garden that meets it; "runs use the published generation" would contradict the hold.
    const extra = [...(floor === null ? [] : [floor]), ...(source === null ? [] : [source]), ...(ahead === null || floor !== null ? [] : [ahead])];
    return this.withBaseSkill(extra.length === 0 ? base : { ...base, findings: [...base.findings, ...extra] });
  }

  /** The reported block carries the base skill posture and its finding (crew#554) — the seam's one answer to "is the discipline skill handed". */
  private withBaseSkill(health: SkillsHealth): SkillsHealth {
    const posture = health.state === 'publishing' ? this.reportedBaseSkill() : this.lastBaseSkill;
    const findings = posture?.finding === null || posture?.finding === undefined ? health.findings : [...health.findings, posture.finding];
    return { ...health, findings, baseSkill: posture };
  }

  /** Boot entry point. Never throws; never fails open (module header). Idempotent: a seeded, published root is only re-verified. */
  async apply(): Promise<SkillsHealth> {
    const root = this.store.root;
    let ready: Awaited<ReturnType<SkillsStore['ensureReady']>>;
    try {
      ready = await this.store.ensureReady();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.live.exported(null); // no published generation is handed to launches from here on
      if (err instanceof SkillsSourceUnavailableError && err.tooOld !== null) {
        // crew#753: a garden IS installed but it is older than the minimum. Never let the engine
        // fall back to it: hand a refusal path so every launch fails loudly, and say found vs required.
        const refusal = refusalPath(root, 'skills.garden');
        applySkillsSnapshotEnv(refusal);
        const finding = gardenTooOldFinding(err.tooOld, 'the installed plugin');
        this.log(`[skills] skills.garden: ${finding.message}; ${SKILLS_SNAPSHOT_ENGINE_ENV}=${refusal}`);
        return this.record({
          state: 'config-error',
          root,
          current: null,
          engineInput: refusal,
          stateHome: canonicalCrewStateHome(),
          findings: [finding],
          baseSkill: null,
        });
      }
      if (err instanceof SkillsSourceUnavailableError) {
        applySkillsSnapshotEnv(null, this.bootSnapshot);
        // Say what actually happened to the variable: the boot value is restored EXACTLY — a path,
        // an explicitly EMPTY value, or nothing (deleted). Set-but-empty is a configuration error
        // core refuses (design v3.5 §4): it is preserved, reported as `skills.config`, and never
        // widened into the live-cache fallback rung — only an ABSENT variable reaches that rung.
        const restored = process.env[SKILLS_SNAPSHOT_ENGINE_ENV];
        if (restored === '') {
          const detail = `${SKILLS_SNAPSHOT_ENGINE_ENV} is set but EMPTY — a configuration error core refuses at every launch (export a snapshot path, or unset it to reach the live-plugin fallback); and there is no plugin to publish from: ${message}`;
          this.log(`[skills] skills.config: ${detail}`);
          return this.record({
            state: 'config-error',
            root,
            current: null,
            engineInput: '',
            stateHome: canonicalCrewStateHome(),
            findings: [{ kind: 'skills.config', severity: 'error', message: detail }],
          baseSkill: null,
          });
        }
        this.log(
          restored === undefined
            ? `[skills] skills.fallback: ${message}; ${SKILLS_SNAPSHOT_ENGINE_ENV} left unset (this process booted without one) — the engine resolves the live installed plugin itself`
            : `[skills] skills.fallback: ${message}; ${SKILLS_SNAPSHOT_ENGINE_ENV} restored to the boot value ${restored} (an operator export / harness arming survives the fallback) — the engine reads that path`,
        );
        return this.record({
          state: 'fallback',
          root,
          current: null,
          engineInput: restored ?? null,
          stateHome: canonicalCrewStateHome(),
          findings: [{ kind: 'skills.fallback', severity: 'warning', message }],
          baseSkill: null,
        });
      }
      const refusal = refusalPath(root, 'skills.config');
      applySkillsSnapshotEnv(refusal);
      this.log(`[skills] skills.config: skills root ${root} is unusable — ${message}; ${SKILLS_SNAPSHOT_ENGINE_ENV}=${refusal} so every launch fails loudly until it is fixed`);
      return this.record({
        state: 'config-error',
        root,
        current: null,
        engineInput: refusal,
        stateHome: canonicalCrewStateHome(),
        findings: [{ kind: 'skills.config', severity: 'error', message }],
          baseSkill: null,
      });
    }
    if (ready.seeded) this.log(`[skills] seeded ${root} from ${ready.source === null ? 'a source the seed did not record' : describeSeedSource(ready.source)}`);
    if (ready.published !== null && ready.published.verdict === 'blocked') {
      // The user reads this in the Nerve Center: say WHY in plain words, with no machine kind prefix
      // (`venv-failed:`) and no path (FINDINGS B1). The store already words each blocking finding's
      // evidence for a human; scrub any stray home path belt-and-suspenders.
      const named = ready.published.findings
        .filter((f) => f.severity === 'blocking')
        .map((f) => scrubHomePaths(f.evidence))
        .join('; ');
      const refusal = refusalPath(root, 'skills.blocked');
      applySkillsSnapshotEnv(refusal);
      this.store.live.exported(null);
      const message = `Skills can't be published: ${named}`;
      this.log(`[skills] skills.blocked: ${message}; ${SKILLS_SNAPSHOT_ENGINE_ENV}=${refusal} so every launch fails loudly until the catalog is fixed and published`);
      const blocked = this.record({
        state: 'blocked',
        root,
        current: null,
        engineInput: refusal,
        stateHome: canonicalCrewStateHome(),
        findings: [{ kind: 'skills.blocked', severity: 'error', message }],
          baseSkill: null,
      });
      this.logSourceWarning(blocked);
      return blocked;
    }
    if (ready.published !== null && ready.published.verdict === 'warnings') {
      // A first publish WITH warnings landed (design v3.4 §1): the snapshot is written and handed
      // over; the warnings are upstream content bugs the operator fixes locally or upstream — say
      // them once, by kind and file:line, so the day-one log is honest about what shipped.
      const named = ready.published.findings.map((f) => `${f.kind}${f.file === null ? '' : ` ${f.file}${f.line === null ? '' : `:${f.line}`}`}`).join('; ');
      this.log(`[skills] first publish landed with ${ready.published.findings.length} warning(s) (published as found; fix in the editor or upstream): ${named}`);
    }
    if (ready.published !== null) this.notePublished(ready.published);
    // crew#1145: a generation `ensureReady` just verified is exported as verified — the old second
    // walk of the same generation doubled the warm boot. A first publish is verified here, paced.
    if (ready.current !== undefined) this.exportCurrent(ready.current);
    else await this.afterPublishPaced(budgetPacer());
    const health = this.health();
    this.logSourceWarning(health);
    return health;
  }

  /** Say once, at boot, that the current baseline is the installer copy (design v3.6) — the finding itself persists in `health()`. */
  private logSourceWarning(health: SkillsHealth): void {
    const source = health.findings.find((f) => f.kind === 'skills.source');
    if (source !== undefined) this.log(`[skills] skills.source: ${source.message}`);
  }

  /**
   * One CoreEvent from the daemon's event listener: pins the generation the engine reports it
   * handed the live run the event belongs to, releases (and reaps) at the run's terminal frame —
   * live-generations.ts.
   */
  observe(event: CoreEvent): void {
    this.store.observeEvent(event);
  }

  /**
   * One launch notice from the adapter (`CoreAdapter.onLaunch`): the daemon is handing a run or
   * campaign to the engine — open its launch pin at the generation the env exports right now,
   * BEFORE the engine call, so no spawn can read the env ahead of the pin — or the engine refused
   * it (release the pin; nothing will spawn). The pin is otherwise released only by the engine's
   * `skillsSnapshotHanded` report or the terminal frame — never by publish count (codex round 4).
   */
  launched(notice: LaunchNotice): void {
    if (notice.status === 'handed') this.store.live.launched(notice.kind, notice.id);
    else if (notice.status === 'rejected') this.store.live.launchRejected(notice.kind, notice.id);
    // `accepted` changes nothing here: the pin opened at `handed` is released by the engine's report.
  }

  /**
   * Remember what a publish that minted a generation landed with (F-E2E-002), so `health()` reports
   * its warnings beside the generation instead of only logging them. Called by the boot ladder and
   * by `POST /skills/publish` before the export; an `unchanged` publish minted nothing and keeps
   * what the generation already reports.
   */
  notePublished(result: Pick<SkillPublishResult, 'verdict' | 'findings' | 'snapshot' | 'unchanged'>): void {
    if (result.snapshot === null || result.unchanged === true) return;
    const findings: SkillsHealthFinding[] =
      result.verdict === 'warnings'
        ? result.findings
            .filter((f) => f.severity === 'warning')
            .map((f) => ({
              kind: 'skills.publish-warning' as const,
              severity: 'warning' as const,
              message: `${f.kind}${f.file === null ? '' : ` ${f.file}${f.line === null ? '' : `:${f.line}`}`}: ${f.evidence} — generation ${result.snapshot?.gen} was published with it as found; fix it in the editor or upstream`,
            }))
        : [];
    this.publishWarnings = { gen: result.snapshot.gen, findings };
  }

  /**
   * Export the VERIFIED current snapshot for the engine — the ONE engine input (v3.4 §2). With
   * nothing published (or an unverifiable `current`) the engine input is NOT touched here — `apply`
   * decided it. Answers the health it recorded, or `null` when there was nothing to export.
   */
  afterPublish(): SkillsHealth | null {
    let current: CurrentSnapshot | null;
    try {
      current = this.store.currentSnapshot();
    } catch (err) {
      return this.recordConfigError(err);
    }
    return this.exportedWithinFloor(this.exportCurrent(current));
  }

  /**
   * `afterPublish` on the event loop (crew#852): the generation's verification — a full walk and
   * hash of what was just published — runs as paced steps, so the publish route's response and
   * every other request keep moving while it verifies. Same ladder, same record.
   */
  async afterPublishPaced(pacer: Pacer): Promise<SkillsHealth | null> {
    let current: CurrentSnapshot | null;
    try {
      current = await this.store.currentSnapshotPaced(pacer);
    } catch (err) {
      return this.recordConfigError(err);
    }
    return this.exportedWithinFloor(this.exportCurrent(current));
  }

  /** crew#1447: a generation exported after the ladder landed is held when it, too, is below the floor. */
  private exportedWithinFloor(health: SkillsHealth | null): SkillsHealth | null {
    if (health === null || this.holdBelowGardenFloor() === null) return health;
    return this.health();
  }

  /** The ladder's `config-error` rung: `current` would not verify — the engine input is pointed at the refusal path. */
  private recordConfigError(err: unknown): SkillsHealth {
    {
      const message = err instanceof Error ? err.message : String(err);
      const refusal = refusalPath(this.store.root, 'skills.config');
      applySkillsSnapshotEnv(refusal);
      this.store.live.exported(null);
      this.log(`[skills] skills.config: ${message}; ${SKILLS_SNAPSHOT_ENGINE_ENV}=${refusal}`);
      return this.record({
        state: 'config-error',
        root: this.store.root,
        current: null,
        engineInput: refusal,
        stateHome: canonicalCrewStateHome(),
        findings: [{ kind: 'skills.config', severity: 'error', message }],
          baseSkill: null,
      });
    }
  }

  /** The ladder's upper rungs for a verified (or absent) `current`: export it, pin it, judge the rules identity, record. */
  private exportCurrent(current: CurrentSnapshot | null): SkillsHealth | null {
    if (current === null) {
      this.store.live.exported(null);
      this.refreshBaseSkill();
      return null;
    }
    applySkillsSnapshotEnv(current.path);
    // Record the generation the env now hands to launches: every launch the adapter announces from
    // here on opens its pin at this generation (and accumulates later publishes) until the engine's
    // `skillsSnapshotHanded` says which one it used or the run ends (live-generations.ts).
    this.store.live.exported(current.gen);
    // Published under OTHER portability rules (F-083): accepted and exported all the same — the ONE
    // warning names the rows that derive differently, the seat consequence, and the re-publish that
    // clears it. The EDITOR manifest is re-derived under the running rules first (review M2), so the
    // `GET /skills` rows and `current.drift` answer from the same rule table; a re-derivation that
    // cannot land (a manifest that cannot be written) is logged and said in the finding — it never
    // turns an accepted generation into a refusal.
    let rederived: { moved: number } | null = null;
    if (current.rules.stale) {
      try {
        const r = this.store.rederiveUnderRunningRules();
        rederived = { moved: r.moved.length };
        if (r.moved.length > 0) {
          this.log(`[skills] skills.stale-rules: re-derived the editor manifest under the current rules — ${r.moved.map((x) => `${x.name} (portable ${String(x.from)} → ${String(x.to)})`).join(', ')} (revision ${r.revision})`);
        }
        for (const f of r.refused) this.log(`[skills] skills.stale-rules: re-derivation skipped ${f.skill ?? f.file ?? 'a skill'} — ${f.kind}: ${f.evidence}`);
      } catch (err) {
        this.log(`[skills] skills.stale-rules: the editor manifest could not be re-derived under the current rules: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const stale = staleRulesFinding(current, rederived);
    if (stale !== null) this.log(`[skills] skills.stale-rules: ${stale.message}`);
    return this.record(
      {
        state: 'published',
        root: this.store.root,
        current: { gen: current.gen, path: current.path },
        engineInput: current.path,
        stateHome: canonicalCrewStateHome(),
        findings: [...(stale === null ? [] : [stale]), ...(this.publishWarnings?.gen === current.gen ? this.publishWarnings.findings : [])],
        baseSkill: null,
      },
      current,
    );
  }

  /** Store the ladder's outcome; answer it as `health()` reports it (the live `skills.source` warning included). */
  private record(health: SkillsHealth, verified?: CurrentSnapshot): SkillsHealth {
    this.lastHealth = health;
    this.gardenHold = false;
    this.lastVerified = health.state === 'published' ? (verified ?? null) : null;
    // The base skill is judged against THIS outcome (crew#554): a generation just published (or
    // refused) changes what the engine is handed, so the variable follows the ladder every time.
    this.refreshBaseSkill(verified);
    return this.health();
  }
}
