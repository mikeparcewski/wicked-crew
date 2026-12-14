/**
 * One daemon per team store (crew#2155, coord ruling O1). The first release shares the stores for visibility and recovery
 * but has exactly one daemon own run state and the engine queues; a second daemon on the same team store would silently
 * split them. At boot the daemon claims the team store (a Postgres advisory lock held for its life); a second one refuses
 * to start, loudly, unless the operator says otherwise. A lost claim (a dropped session, a restarted server) is reported
 * on every check until it is back.
 */

export type DaemonClaimAnswer = 'not-team' | 'claimed' | 'held-elsewhere' | `unknown: ${string}`;

export interface GuardDecision {
  /** `true`: do not start. */
  refuse: boolean;
  /** Printed to stderr; `null` when there is nothing to say. */
  message: string | null;
}

export const ALLOW_SECOND_DAEMON_ENV = 'WICKED_ALLOW_SECOND_DAEMON';

export function guardDecision(answer: DaemonClaimAnswer, env: NodeJS.ProcessEnv): GuardDecision {
  const allowed = ['1', 'true', 'yes', 'on'].includes((env[ALLOW_SECOND_DAEMON_ENV] ?? '').trim().toLowerCase());
  if (answer === 'not-team' || answer === 'claimed') return { refuse: false, message: null };
  if (answer === 'held-elsewhere') {
    return allowed
      ? {
          refuse: false,
          message:
            `[crew] WARNING: another daemon already runs on this team store, and ${ALLOW_SECOND_DAEMON_ENV} is set, so this one runs anyway. ` +
            'Run state and the governance and QE queues are owned by ONE daemon per team store in this release: this daemon splits them. Stop one of the two.',
        }
      : {
          refuse: true,
          message:
            '[crew] another daemon already runs on this team store. This release supports ONE daemon per team store (shared stores give every teammate visibility and recovery, not a second writer), so this one will not start. ' +
            `Stop the other daemon, or set ${ALLOW_SECOND_DAEMON_ENV}=1 to run this one anyway (it will split state). ` +
            "If you are sure no other daemon runs (a power loss can leave the database holding the dead daemon's session): look at the database's backend holding the advisory lock (pg_locks joined to pg_stat_activity), confirm it is the dead daemon's, and terminate that one backend pid. Never terminate a session you have not confirmed is dead.",
        };
  }
  // The store could not be asked (down at boot): fail open, loudly, since refusing to start on an unreachable store would
  // take the whole daemon down for a store the first emit will report on anyway.
  return {
    refuse: false,
    message: `[crew] could not check whether another daemon runs on this team store (${answer.slice('unknown: '.length)}); starting without the one-daemon guard`,
  };
}

/** Said on each check while the claim is gone; `null` while it holds (or was never made). */
export function liveMessage(live: string): string | null {
  return live === 'false'
    ? '[crew] WARNING: this daemon lost its claim on the team store (the database session ended or the server restarted), so another daemon may now run on it. Restart this daemon, or stop the other one.'
    : null;
}

export const GUARD_CHECK_MS = 30_000;

export interface BootGuardDeps {
  /** `Core.claimTeamDaemon`; `null` on an engine without it. */
  claim: () => Promise<string | null>;
  /** `Core.teamDaemonLive`. */
  live: () => Promise<string | null>;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  exit: (code: number) => void;
  every?: (fn: () => void, ms: number) => { unref(): unknown };
}

/**
 * The boot wiring: claim the team store BEFORE the daemon serves (a refusal exits there), then check every 30 s. After a
 * `claimed` the check reports a lost claim; after `unknown` (the store was down at boot) it tries the claim again, so the
 * guard comes on when the store is back, and says so once. Returns `true` when the daemon should go on starting.
 */
export async function bootTeamGuard(d: BootGuardDeps): Promise<boolean> {
  const answer = await d.claim();
  if (answer === null) return true;
  const decision = guardDecision(answer as DaemonClaimAnswer, d.env);
  if (decision.message !== null) d.log(decision.message);
  if (decision.refuse) {
    d.exit(1);
    return false;
  }
  if (answer === 'not-team') return true;
  let state: 'claimed' | 'unknown' | 'held' = answer === 'claimed' ? 'claimed' : answer === 'held-elsewhere' ? 'held' : 'unknown';
  if (state === 'held') return true; // allowed override: warned once above; nothing to re-check
  let busy = false;
  const tick = (): void => {
    if (busy) return;
    busy = true;
    const run = async (): Promise<void> => {
      if (state === 'claimed') {
        const live = await d.live();
        const m = live === null ? null : liveMessage(live);
        if (m !== null) d.log(m);
        return;
      }
      const again = await d.claim();
      if (again === 'claimed') {
        state = 'claimed';
        d.log('[crew] the team store is reachable now: this daemon holds the one-daemon claim');
      } else if (again === 'held-elsewhere') {
        state = 'held';
        d.log('[crew] WARNING: another daemon runs on this team store (found when the store came back); this release supports ONE daemon per team store, so they split state. Stop one of the two.');
      }
    };
    void run().catch(() => undefined).finally(() => { busy = false; });
  };
  const timer = (d.every ?? ((fn, ms) => setInterval(fn, ms)))(tick, GUARD_CHECK_MS);
  timer.unref();
  return true;
}
