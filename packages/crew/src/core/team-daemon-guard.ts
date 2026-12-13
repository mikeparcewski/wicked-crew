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
            `Stop the other daemon, or set ${ALLOW_SECOND_DAEMON_ENV}=1 to run this one anyway (it will split state).`,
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
