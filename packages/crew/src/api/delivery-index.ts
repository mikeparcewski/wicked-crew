/**
 * The run→delivered-PR index (CREW-UX-8, crew#321).
 *
 * `LaunchRunBody.deliver?: 'pr'` is input-only; the deliver phase computes the PR URL
 * (`core/deliver.ts` — re-derived from the remote, refused without one) and prints it as the
 * unit's last output line, which is console text, not a wire. This index is the read-side
 * latency layer that lets the run DTOs echo `session.delivery` on BOTH `GET /runs` and
 * `GET /runs/:id` without a `workOutput` read per request — the persisted field that makes a
 * list surface's "4 of 5 siblings delivered" rollup affordable without an N-fetch fan-out
 * (wicked-studio#27).
 *
 * Mirrors `RetryIndex`/`GuidanceIndex`'s posture exactly: the DURABLE record is the audit
 * trail (the engine run record has no such field) — action `run.delivered`, `detail.url` —
 * hydrated once at server start (best-effort: a missing or unreadable trail leaves deliveries
 * blank, the pre-#321 behavior, not an error) and updated at the same post-terminal point
 * that writes the audit entry.
 *
 * KNOWN LIMIT (stated in the contract too): runs that delivered before this landed have no
 * `run.delivered` entry and carry no field. Do NOT backfill by scanning `work_output` at
 * hydrate — that is an unbounded boot cost. Historical runs still resolve their URL through
 * the per-run output endpoint.
 */

import type { DeliveryAssurance } from 'wicked-crew-api-types';
import type { AuditLog } from './audit.js';
import type { AgentSession, RecordedEvent, SessionView, WorkUnit, WorkflowDef } from '../core/types.js';
import { execCapped } from '../core/exec.js';
import { lastDeliverMarker, trustedDeliverOutcome } from '../core/deliver-triage.js';
import {
  DELIVER_LIFT_CONFLICT_MARKER,
  DELIVER_PHASE_ID,
  DELIVER_PUSHED_NO_PR_MARKER,
  DELIVER_PUSH_REJECTED_MARKER,
  isSafeRefName,
  pushedOnlyFrom,
  type PushedOnlyDelivery,
} from '../core/deliver.js';
import { runIdentityOf, runWorkflowDef } from '../core/run-identity.js';
import { coreUnitId } from './evidence.js';
import { lastIndexOf, lostAfter } from '../core/run-history.js';

/** What `AgentSession.delivery` + `deliverUrl` spell on the wire (api-types 0.18.0, crew#393). */
export interface DeliveryState {
  delivery: 'delivered' | 'pushed' | 'stranded' | 'vacuous' | 'none';
  /** Present exactly when `delivery === 'delivered'`. */
  deliverUrl?: string;
  /** Present exactly when `delivery === 'pushed'` (N1): the run branch that is on the remote. */
  deliverBranch?: string;
  /** Present exactly when `delivery === 'pushed'`: the remote it was pushed to, userinfo removed. */
  deliverRemote?: string;
}

/** The wire spelling of a recorded push-only delivery (N1). */
export function pushedState(p: PushedOnlyDelivery): DeliveryState {
  return { delivery: 'pushed', deliverBranch: p.branch, deliverRemote: p.remote };
}

/**
 * Does this workflow DEFINITION do code work — the ONE predicate crew already applies at launch
 * (`routes.ts` `POST /runs`: `deliver` defaults to `'pr'` only for such a def): some phase declares
 * `executes_code` and is not the evaluator's. Hoisted here (DES-L8 §5 PR-8A; adjudicated §4.8) so
 * the launch-time default and the read-time classification below cannot drift —
 * `tests/delivery-classification.test.ts` pins this function equal to the inline rule for every
 * shipped def — by DRIVING `POST /runs` with no `deliver` and reading the `run.launched` audit
 * `detail.deliver` the closure's own rule produced (never a copy of the predicate). The inline call
 * in the `POST /runs` closure stays this train; its 3-line swap to this import is a follow-up in
 * that closure's owner lane.
 */
export function isCodeWorkDef(def: WorkflowDef): boolean {
  return def.phases.some((p) => p.executes_code === true && p.role !== 'evaluator');
}

/** The phase id a planned unit carries — the `<base>:<phase>` suffix (`qe/acceptance.ts`'s rule);
 *  `''` for a free-text unit (`u1`, `u2`, …) or a legacy id with no colon. */
export function phaseIdOf(unitId: string): string {
  const colonIdx = unitId.indexOf(':');
  return colonIdx >= 0 ? unitId.slice(colonIdx + 1) : '';
}

/**
 * Could THIS run ever have delivered (crew#481 / F-BM-006 list half; D-14 — a READ-TIME derivation,
 * nothing persisted)? TRUE when a `deliver` unit was planned (the composed per-run phase or an
 * operator overlay's own), when the def is unknown (`null` — a free-text `wf-…` run or a def the
 * registry no longer holds: today's candidacy, never narrowed on a guess), or when the def does
 * code work ({@link isCodeWorkDef}). FALSE only for a RESOLVED def with no deliver unit and no
 * code-work phase — `capture-learnings`, `steering-author`, … — whose
 * completed runs then read `delivery: 'none'` instead of the stranded/vacuous a live worktree used
 * to earn them (the board's "nine runs need you" after onboarding). A code-work run launched with
 * `deliver: 'none'` stays a candidate: its work is on `wicked/<id>`, liftable post hoc.
 *
 * App turns land through the Apps store. For other PRESET or USER-PLAN runs (seam X2),
 * delivery depends on what the plan CONTAINS, never on a def looked up by
 * name: it could deliver when one of its planned units does code work (`executes_code`, not the
 * evaluator's — the same rule as {@link isCodeWorkDef}, over the units the engine planned). With
 * no planned units yet it stays a candidate, and so does a run whose PA is still scoping its plan
 * (`team_plan.scope`, wicked-core#633 X1): its only unit is the read-only `pa-scope` step, which
 * says nothing about what the plan will contain. `def` is not read for such a run.
 */
export function runCanDeliver(view: SessionView, def: WorkflowDef | null): boolean {
  const units = view.units ?? [];
  // A planned `deliver` step: by phase id, or by its catalog id on a preset/user-plan run.
  if (units.some((u) => phaseIdOf(u.id) === DELIVER_PHASE_ID || u.catalog === DELIVER_PHASE_ID)) {
    return true;
  }
  const identity = view.session !== undefined ? runIdentityOf(view) : null;
  // An Apps turn retains its builder tree for preview and local acceptance.
  // Apps owns the result. An explicit deliver unit above still takes priority.
  if (identity?.kind === 'preset' && (identity.name === 'apps-turn' || identity.name === 'apps-turn-solo')) return false;
  if (identity?.kind === 'preset' || identity?.kind === 'user_plan') {
    if (units.length === 0 || view.session?.team_plan?.scope != null) return true;
    return units.some((u) => u.executes_code === true && u.role !== 'evaluator');
  }
  if (def === null) return true;
  return isCodeWorkDef(def);
}

/**
 * The ONE def-awareness closure the daemon hands its delivery cache and its campaigns rollup —
 * `runCanDeliver` over the def registered under the run's recorded NAME (`runWorkflowDef`, seam
 * X2: its preset or workflow, never a phase-sequence guess). Built for a READ path: a run with no
 * name (a user plan, free text, a fake adapter's minimal session, an older record), no `units`, or a
 * registry that throws resolves NO def ⇒ `runCanDeliver(view, null)` ⇒
 * today's candidacy — never a 500 on `GET /runs` (the auth-required suite's `{ id, status }`
 * sessions are exactly this shape). Absence of an answer is today's label, not an error.
 */
export function canDeliverResolver(
  listWorkflows: () => WorkflowDef[],
  log?: (msg: string) => void,
): (view: SessionView) => boolean {
  return (view) => {
    let def: WorkflowDef | null = null;
    try {
      def = view.session !== undefined ? runWorkflowDef(view, listWorkflows() ?? []) : null;
    } catch (err) {
      // A registry that cannot answer is the ABSENCE of a def, not a verdict: the run keeps today's
      // candidacy (never `none` on an error, never a 500) — and the defect is SAID, never swallowed.
      log?.(
        `[runs] delivery classification: the workflow registry could not answer for ${view.session?.id ?? '?'} (reads as a candidate): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      def = null;
    }
    return runCanDeliver(view, def);
  };
}

/**
 * The tri-state delivery derivation (crew#393) — HONEST by construction, computed at DTO
 * assembly from three facts and nothing else:
 *
 *   1. a recorded PR URL (the `run.delivered` trail via {@link DeliveryIndex}) ⇒ `'delivered'`;
 *   1b. a recorded PUSH-ONLY delivery (N1: the branch is on a non-GitHub origin, no PR could be
 *      opened — the same trail, `detail.pushed`) ⇒ `'pushed'`. Without it, every successful
 *      delivery to a local/SSH/GitLab origin read `'stranded'` ("sitting uncommitted… No PR is on
 *      record") and offered a post-hoc "open a PR" that cannot succeed;
 *   2. otherwise a COMPLETED repo-scoped run whose worktree still exists on disk ⇒ `'stranded'`
 *      — reviewable work nobody lifted into a PR. This is a derivation over the run record's
 *      existing fields (`status`, `repo_ref`, `workdir`) plus one stat, so runs recorded BEFORE
 *      this field existed (the run 83052f0b class) read `'stranded'` exactly like new ones;
 *   3. everything else ⇒ `'none'`: repo-less runs, non-terminal runs, failed/cancelled runs
 *      (their unit rejection already spells the failure), and completed runs whose worktree
 *      was cleaned up (nothing left to lift).
 *
 * `worktreeExists` is injected (a `fs.existsSync` in production) so route tests can pin the
 * derivation without staging real directories.
 *
 * `canDeliver` (crew#481, D-14) is the def-awareness — {@link runCanDeliver}'s answer, resolved by
 * the caller (the cache dep / the rollup dep) so this fn stays a pure derivation: `false` answers
 * `'none'` for a completed run whose def could never have delivered, AFTER the url check (a recorded
 * PR always wins, whatever the def) and BEFORE the worktree stat (nothing there is liftable work).
 * Defaults to `true` = today's behaviour for every caller that has no def in hand.
 */
export function deliveryStateOf(
  session: Pick<AgentSession, 'status' | 'repo_ref' | 'workdir'>,
  url: string | undefined,
  worktreeExists: (path: string) => boolean,
  canDeliver: boolean = true,
  pushed?: PushedOnlyDelivery,
): DeliveryState {
  if (url !== undefined) return { delivery: 'delivered', deliverUrl: url };
  // A recorded push is a delivery, whatever the def or the worktree say — like a recorded PR.
  if (pushed !== undefined) return pushedState(pushed);
  if (!canDeliver) return { delivery: 'none' };
  if (
    session.status === 'completed' &&
    session.repo_ref != null &&
    typeof session.workdir === 'string' &&
    session.workdir !== '' &&
    worktreeExists(session.workdir)
  ) {
    return { delivery: 'stranded' };
  }
  return { delivery: 'none' };
}

/** The probes behind the `'vacuous'` derivation (crew#311) — injected so route tests can pin the
 *  derivation without staging real repos; production wires the memoized git probes below.
 *
 *  FAILURE CONTRACT (PR #435 review): a production git probe THROWS
 *  {@link VacuityProbeUnavailable} when git could not answer — spawn failure, timeout, a
 *  worktree or repo racing teardown, a non-git directory. That is the ABSENCE of an answer, not
 *  a verdict, and the caller owns the degrade: the delivery cache retries WITHOUT recording
 *  (never caching a failed probe as an honest label), and the campaigns rollup serves that one
 *  request the stat-only tri-state. Injected test probes return plain booleans. */
export interface VacuityProbes {
  /** One stat — the `'stranded'` gate (crew#393; `fs.existsSync` in production). */
  worktreeExists: (path: string) => boolean;
  /** True ⇔ the worktree POSITIVELY carries no contribution (both git instruments empty). */
  worktreeIsClean: (path: string) => Promise<boolean>;
  /** True ⇔ the run's `wicked/<runId>` branch in the repo `repoRef` names POSITIVELY carries no
   *  commits of its own (or no longer exists) — the reaped-worktree half of vacuity. */
  runBranchIsEmpty: (repoRef: string, runId: string) => Promise<boolean>;
}

/**
 * Thrown by the production probes when git COULD NOT ANSWER — infrastructure absence, not a
 * verdict. The old behavior folded this into `false` ("not clean" / "not empty"), which was
 * safe while every consumer re-probed within a TTL, but the delivery cache records derivations:
 * caching a raced probe's `false` pinned a WRONG 'stranded' on a vacuous run (forever, where no
 * sweep ticks). Distinguishing absence from verdict at the probe layer is what lets the cache
 * refuse to record it.
 */
export class VacuityProbeUnavailable extends Error {
  constructor(what: string, cause: unknown) {
    super(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'VacuityProbeUnavailable';
  }
}

/**
 * The delivery derivation WITH the vacuity split (crew#311) — the async refinement over
 * {@link deliveryStateOf} the run DTOs actually use.
 *
 * The crew#311 class — units all reach `done` while producing NOTHING (three governed builds
 * folded "done" on 280–509 bytes of read-narration over a worktree clean at main's HEAD) — used
 * to be indistinguishable on the wire from real outcomes, in BOTH of its shapes:
 *
 *   - worktree still on disk and clean ⇒ it read `'stranded'`, pointing the operator at a
 *     post-hoc deliver that must refuse (there is nothing to lift);
 *   - worktree already REAPED ⇒ it read `'none'`, silently green. This is the shape a vacuous
 *     completion normally lands in: the engine's terminal reap (FINDING-003,
 *     `reap_worktree_if_clean`) removes exactly the clean trees, and never touches the
 *     `wicked/<runId>` branch — so "reaped tree + empty run branch" is PROOF the run left no
 *     work anywhere, while "reaped tree + commits on the branch" is landed work and stays
 *     `'none'` (nothing left in a worktree to lift).
 *
 * Both shapes now read `'vacuous'`, and only on POSITIVE reads. A missing repo RECORD still
 * reads `false` from the branch probe (a permanent state — the label honestly falls back to
 * `'none'`), but a git failure now PROPAGATES as {@link VacuityProbeUnavailable} instead of
 * silently keeping the pre-existing label: the caller owns the degrade (see the failure
 * contract on {@link VacuityProbes}). (One honest edge: an operator who hand-deleted a
 * completed run's branch has made its work unreachable — it reads vacuous, which is what the
 * run now amounts to.)
 */
export async function deliveryStateWithVacuity(
  session: Pick<AgentSession, 'id' | 'status' | 'repo_ref' | 'workdir'>,
  url: string | undefined,
  probes: VacuityProbes,
  canDeliver: boolean = true,
  pushed?: PushedOnlyDelivery,
): Promise<DeliveryState> {
  const state = deliveryStateOf(session, url, probes.worktreeExists, canDeliver, pushed);
  if (state.delivery === 'pushed') return state;
  // A run that could never have delivered is 'none' by definition (crew#481): no probe can turn
  // "nothing was ever liftable" into vacuous — and the git pair must not be spent finding out.
  if (!canDeliver) return state;
  if (state.delivery === 'stranded') {
    // `deliveryStateOf` only answers 'stranded' after proving workdir is a non-empty string.
    return (await probes.worktreeIsClean(session.workdir as string))
      ? { delivery: 'vacuous' }
      : state;
  }
  if (
    state.delivery === 'none' &&
    session.status === 'completed' &&
    session.repo_ref != null &&
    (await probes.runBranchIsEmpty(session.repo_ref, session.id))
  ) {
    return { delivery: 'vacuous' };
  }
  return state;
}

/** How long a per-worktree cleanliness read is trusted before the next request re-probes. A
 *  terminal run's worktree only changes under operator hands, and `GET /runs` is polled — an
 *  unmemoized probe would be two git subprocesses per stranded run per poll. */
export const WORKTREE_CLEAN_TTL_MS = 30_000;

/** How long a FAILED probe ({@link VacuityProbeUnavailable}) is memoized before a real
 *  re-probe. Deliberately short: a failure is usually a raced teardown or a load spike, and
 *  the delivery cache's retry needs a genuine re-probe in ~a second — but a request-path
 *  consumer (the campaigns rollup) polling over a persistently broken repo must not spawn two
 *  10s-timeout gits per poll tick either. */
export const PROBE_FAILURE_TTL_MS = 1_000;

type ProbeMemo<T> = { at: number; value: T } | { at: number; err: VacuityProbeUnavailable };

/** The shared memo shape for both probes: verdicts live for `ttlMs`, failures for
 *  {@link PROBE_FAILURE_TTL_MS} (re-thrown, not re-spawned, within that window). */
function memoized<T>(
  probe: (key: string) => Promise<T>,
  ttlMs: number,
  now: () => number,
): (key: string) => Promise<T> {
  const memo = new Map<string, ProbeMemo<T>>();
  return async (key: string): Promise<T> => {
    const hit = memo.get(key);
    if (hit !== undefined && now() - hit.at < ('err' in hit ? PROBE_FAILURE_TTL_MS : ttlMs)) {
      if ('err' in hit) throw hit.err;
      return hit.value;
    }
    try {
      const value = await probe(key);
      memo.set(key, { at: now(), value });
      return value;
    } catch (err) {
      const e =
        err instanceof VacuityProbeUnavailable
          ? err
          : new VacuityProbeUnavailable('vacuity probe failed', err);
      memo.set(key, { at: now(), err: e });
      throw e;
    }
  };
}

/**
 * The production `worktreeIsClean` probe: the SAME two read-only instruments as the engine's
 * `worktree_is_clean` — uncommitted paths (`git status --porcelain`, untracked included) and
 * run-branch-only commits (`git log --oneline HEAD --not --exclude=wicked/* --branches`) —
 * memoized per worktree path for {@link WORKTREE_CLEAN_TTL_MS}.
 *
 * A verdict comes only from git ANSWERING: exit 0 with empty/non-empty output. Any failure —
 * git unspawnable, a timeout kill, a 128 "not a git repository", ENOENT from a worktree racing
 * the terminal reap — throws {@link VacuityProbeUnavailable} (memoized for
 * {@link PROBE_FAILURE_TTL_MS}) so no consumer can mistake absence for "not clean" and pin a
 * wrong 'stranded' (PR #435 review). Callers degrade per the {@link VacuityProbes} contract.
 */
export function gitWorktreeIsClean(
  ttlMs: number = WORKTREE_CLEAN_TTL_MS,
  now: () => number = Date.now,
): (path: string) => Promise<boolean> {
  const probe = async (path: string): Promise<boolean> => {
    const gitEmpty = async (args: string[]): Promise<boolean> => {
      try {
        // Read-only git plumbing over the run's own worktree; argv array, never a shell string.
        // GIT_OPTIONAL_LOCKS=0 (git ≥2.15): `git status` otherwise takes index.lock
        // opportunistically to write back a refreshed index — a background probe must never
        // hold a lock a concurrent deliver's `git add`/`git commit` can collide with.
        const { stdout } = await execCapped('git', args, {
          cwd: path,
          timeout: 10_000,
          windowsHide: true,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        });
        return stdout.trim() === '';
      } catch (err) {
        throw new VacuityProbeUnavailable(`git ${args[0] ?? ''} could not answer over ${path}`, err);
      }
    };
    return (
      (await gitEmpty(['status', '--porcelain'])) &&
      (await gitEmpty(['log', '--oneline', 'HEAD', '--not', '--exclude=wicked/*', '--branches']))
    );
  };
  return memoized(probe, ttlMs, now);
}

/**
 * The production `runBranchIsEmpty` probe — the reaped-worktree half of vacuity (crew#311).
 *
 * TRUE only on positive proof that the run left nothing on its branch: either
 * `refs/heads/wicked/<runId>` no longer exists in the run's repo, or it exists and
 * `git log <branch> --not --exclude=wicked/* --branches` is empty (the branch carries no commit
 * of its own — the exact second instrument of the engine's `worktree_is_clean`, aimed at the
 * branch instead of a checkout). A repo the registry no longer RESOLVES reads FALSE — a
 * permanent state, the label honestly falls back to `'none'` — while a git failure or a
 * registry read failure throws {@link VacuityProbeUnavailable} (absence of an answer, PR #435
 * review), memoized for {@link PROBE_FAILURE_TTL_MS}; callers degrade per the
 * {@link VacuityProbes} contract.
 *
 * `resolveRepoRoot` is injected (routes wire it to the adapter's repo registry) and its answer
 * rides the same TTL memo as the verdict, so a `GET /runs` poll costs at most one registry read
 * + one git pair per run per window.
 */
export function gitRunBranchIsEmpty(
  resolveRepoRoot: (repoRef: string) => Promise<string | undefined>,
  ttlMs: number = WORKTREE_CLEAN_TTL_MS,
  now: () => number = Date.now,
): (repoRef: string, runId: string) => Promise<boolean> {
  const probe = async (key: string): Promise<boolean> => {
    const [repoRef, runId] = key.split('\0') as [string, string];
    let root: string | undefined;
    try {
      root = await resolveRepoRoot(repoRef);
    } catch (err) {
      // A registry READ failure is transient infrastructure — not the same fact as the
      // registry answering "no such repo".
      throw new VacuityProbeUnavailable(`repo registry could not answer for ${repoRef}`, err);
    }
    if (root === undefined) return false; // repo record gone — permanent, honestly 'none'
    const branch = `refs/heads/wicked/${runId}`;
    const gitOut = (args: string[]) =>
      // Read-only git plumbing over the registered repo root; argv array, never a shell string.
      // GIT_OPTIONAL_LOCKS=0: same no-opportunistic-locks posture as the worktree probe — this
      // root is the repo a deliver (or the operator) may be writing in right now.
      execCapped('git', args, {
        cwd: root,
        timeout: 10_000,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
    try {
      await gitOut(['rev-parse', '--verify', '--quiet', branch]);
    } catch (err) {
      // `--verify --quiet` on a missing ref is a CLEAN exit 1 — the one verifiable "branch
      // gone". Anything else (git unspawnable, deleted root ⇒ ENOENT, a 128 "not a git
      // repository", a timeout kill) is git NOT ANSWERING.
      if ((err as { code?: unknown }).code === 1) return true;
      throw new VacuityProbeUnavailable(`git rev-parse could not answer over ${root}`, err);
    }
    try {
      const { stdout } = await gitOut([
        'log',
        '--oneline',
        branch,
        '--not',
        '--exclude=wicked/*',
        '--branches',
      ]);
      return stdout.trim() === '';
    } catch (err) {
      throw new VacuityProbeUnavailable(`git log could not answer over ${root}`, err);
    }
  };
  const run = memoized(probe, ttlMs, now);
  return (repoRef: string, runId: string) => run(`${repoRef}\0${runId}`);
}

/**
 * The PR URL in a deliver transcript — crew's own extraction, mirrored
 * (`core/deliver.ts`: `grep -Eo 'https://[^[:space:]]+/pull/[0-9]+' | tail -1`). Requiring
 * the digits keeps `…/pull/new/<branch>` — the create-PR form git prints on every push —
 * from ever matching; the LAST match wins, same as `tail -1`. (crew#720) An Azure DevOps pull
 * request reads `…/_git/<repo>/pullrequest/<id>` (the script's ADO branch greps exactly that);
 * Azure Repos' own push hint, `…/pullrequestcreate?…`, carries no `/<digits>` and never matches.
 */
export function prUrlFrom(text: string): string | null {
  // (crew#2011 C2) A GitLab merge request is `https://<host>/<group>/<project>/-/merge_requests/<iid>`.
  const matches = text.match(/https:\/\/\S+\/(?:pull(?:request)?|-\/merge_requests)\/\d+/g);
  return matches === null ? null : (matches[matches.length - 1] ?? null);
}

/**
 * What an approved deliver unit's transcript puts on the `run.delivered` trail (`detail`).
 *
 * `commit` (CS11, DES-CATALOG-002 rev 8 — "recorded from now on") is the delivered HEAD SHA of the
 * run's branch, read SEPARATELY ({@link readDeliveredCommit}) and attached by the resolver: the
 * transcript names a PR or a push, not the commit, so {@link deliveryRecordFrom} never sets it. It is
 * what the review-change join (`api/review-change.ts`) asks `git merge-base --is-ancestor` to decide
 * whether a candidate run actually contributed to the change under review. Optional on both variants:
 * a run that delivered before this landed, or one whose SHA could not be read, carries no commit and
 * is treated as a contributor (fail-closed — more authors excluded, never fewer).
 */
export type DeliveryRecord =
  | { url: string; commit?: string }
  | { pushed: PushedOnlyDelivery; commit?: string };

/**
 * Write one run's delivery record (crew#321): the durable `run.delivered` audit entry FIRST, then
 * the read-side index, so the index can only LAG a crash (rehydrated at next boot), never hold a
 * record the trail does not. CS11: `record.commit` (the delivered head, when it was read) rides
 * both, so the review-change join and a restarted daemon see the same SHA. The daemon's resolver
 * wiring (`server.ts`) calls exactly this.
 */
export function recordDelivery(
  audit: Pick<AuditLog, 'record'>,
  index: DeliveryIndex,
  actor: Parameters<AuditLog['record']>[1],
  runId: string,
  record: DeliveryRecord,
): void {
  audit.record('run.delivered', actor, { runId, detail: record });
  if ('url' in record) index.set(runId, record.url, undefined, record.commit);
  else index.setPushed(runId, record.pushed, undefined, record.commit);
}

/** The exec seam {@link readDeliveredCommit} reads `git` through — injectable so tests answer
 *  without a real checkout. Same shape as {@link GhExec} in `core/deliver.ts`: a non-throwing
 *  `{ stdout, stderr, code }` where `code` is git's exit status (`null` when it never ran). */
export type DeliveredCommitExec = (
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

/** The production `git` seam for {@link readDeliveredCommit}: {@link execCapped}, with git's
 *  non-zero exit (and every spawn/timeout fault) folded into a `code` rather than a throw, so the
 *  reader's "any failure ⇒ null" contract is a single code check. Read-only plumbing, argv array,
 *  no opportunistic index lock (a deliver may be writing this very root). */
const defaultDeliveredCommitExec: DeliveredCommitExec = async (args, opts) => {
  try {
    const { stdout, stderr } = await execCapped('git', args, {
      cwd: opts.cwd,
      timeout: opts.timeoutMs,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null;
    return { stdout: '', stderr: err instanceof Error ? err.message : String(err), code };
  }
};

/**
 * The delivered HEAD commit of a run's branch (CS11, DES-CATALOG-002 rev 8), or `null`.
 *
 * `git -C <root> rev-parse --verify -q refs/heads/<branch>^{commit}`. Two separate jobs here:
 *   - the `refs/heads/` qualification pins the lookup to the LOCAL BRANCH namespace, so a same-named
 *     TAG (`wicked/<runId>`) can never answer. `^{commit}` alone does not do this: it peels an
 *     annotated tag to its commit and accepts a lightweight tag that points at a commit, and when a
 *     branch is absent a same-named tag takes precedence — it establishes the resulting OBJECT TYPE,
 *     not that the input named a branch (cs11-b review P1/security). An already-qualified
 *     `refs/heads/...` name is accepted as-is.
 *   - the exact ref is read with `show-ref --verify` (no revision-name fallback to `refs/tags/<name>`),
 *     then confirmed to be a commit; an absent branch is a clean non-zero exit, so it is `null`.
 * Bounded to 5 s. Returns the 40-hex SHA on a clean read, and `null` on ANY failure (git not
 * answering, a non-zero exit, a non-SHA answer) — the review-change join reads `null` as "could not
 * be read" and keeps the run a contributor, so a flaky read can never silently DROP an author.
 *
 * Refuses a branch that fails {@link isSafeRefName} before it reaches argv: a run-branch name comes
 * from the engine, but this function is called from the audit/launch path too, and a ref that could
 * carry `..`, a leading `-`, or `.lock` is never handed to git.
 */
export async function readDeliveredCommit(
  repoRoot: string,
  branch: string,
  exec: DeliveredCommitExec = defaultDeliveredCommitExec,
): Promise<string | null> {
  if (!isSafeRefName(branch)) return null;
  // Pin to the local-branch namespace so a same-named tag never answers (cs11-b review P1/security).
  const ref = branch.startsWith('refs/heads/') ? branch : `refs/heads/${branch}`;
  try {
    // `show-ref --verify` reads EXACTLY that ref: unlike a revision name, it never falls back to
    // `refs/tags/<name>` (a tag literally named `refs/heads/wicked/<id>` cannot answer; codex r2).
    const exact = await exec(['show-ref', '--verify', '--hash', ref], { cwd: repoRoot, timeoutMs: 5_000 });
    if (exact.code !== 0) return null;
    const sha = exact.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return null;
    // ...and the object it names must be a commit (a branch never names anything else, but say so).
    const { stdout, code } = await exec(['rev-parse', '--verify', '-q', `${sha}^{commit}`], {
      cwd: repoRoot,
      timeoutMs: 5_000,
    });
    if (code !== 0) return null;
    return stdout.trim() === sha ? sha : null;
  } catch {
    // The seam is non-throwing by contract, but a hand-written test double might throw — absence of
    // an answer is `null`, never a crash on the delivery-record path.
    return null;
  }
}

/**
 * Was the deliver unit's push still the branch tip when this terminal frame fired (CS11, cs11-b
 * review P1/correctness)? TRUE only when BOTH records say so:
 *   - every unit after the deliver unit still reads `pending` (the CS11 check), AND
 *   - the engine's run log (`adapter.runEvents`) shows the deliver unit dispatched and NO other unit
 *     dispatched after the deliver unit's last dispatch (crew#2008; any `ord`, an earlier one too, crew#2016).
 *
 * (crew#2008) Status alone cannot say a later phase ran: the plan stamps every unit `distributed`
 * (wicked-core `apply_distributions`), a send-back's rewind stamps every unit after its target `pending`
 * (wicked-core `rewind_writes`), and dispatch writes no status. So after a send-back a phase after Deliver
 * can run, and commit, while it reads `pending`. The engine emits `unitDispatched {session, ord, attempt}`
 * from its one dispatch funnel before the unit runs, and the log reader returns frames in emission (file)
 * order, which is the order read here. `seq` is NOT a sort key: an engine before core#408 reset it on
 * restart (wicked-core `event_log.rs`, `read_run`).
 *
 * The log alone is not enough either: it is best effort (the engine's writer drops a failed write, and the
 * read barrier gives up after 5 s), so a later dispatch can be missing from it. Hence BOTH: a commit is
 * recorded only where the status check alone would also record one, so this can never record a commit
 * main would not.
 *
 * FALSE, so no commit is recorded, on every unknown: no log (`null`/`undefined`, an addon without the
 * binding), records lost in the run's current life (an `eventLogGap` after its last `sessionStarted`, crew#2024
 * item 1), no dispatch of the deliver unit in it, no deliver unit at all, or a worker a reassign superseded
 * (`unitReassigned.supersededAttempt`, in any life) with no matching `supersededWorkerExited` logged before
 * Deliver's last dispatch, or a reassign frame whose `supersededAttempt` is missing (crew#2024 item 4).
 *
 * WHY it gates the terminal-frame commit read: the engine supports a deliver phase that is not the
 * last phase. If delivery pushes C1 and a LATER phase then commits C2 onto `wicked/<id>` before the
 * terminal frame, reading the mutable local branch records C2 — but the PR is still at C1, so the
 * review-change join's `merge-base --is-ancestor C2 C1` returns 1 and drops a run that contributed
 * (and lets its authors review their own change). When a later unit ran we therefore record NO
 * commit; the join then reads the absent commit as "could not be read" and keeps the run
 * (fail-closed — more authors excluded, never fewer). FALSE when there is no deliver unit at all
 * (nothing to anchor the read to): conservative, so the caller omits the commit.
 *
 * RESIDUAL (stated, not chased): a person who hand-commits on the retained `wicked/<id>` branch after a
 * daemon crash and before this record is written moves the tip too; no crew actor does that.
 */
export function noUnitDispatchedAfterDeliver(view: SessionView, events: readonly RecordedEvent[] | null | undefined): boolean {
  const deliver = deliverUnitOf(view);
  if (deliver === null || events == null) return false;
  if (!(view.units ?? []).every((u) => u.ord <= deliver.ord || u.status === 'pending')) return false;
  const runId = view.session.id;
  // (crew#2024 item 1) Records lost in the run's current life (after its last `sessionStarted`) may include a later
  // dispatch: the log cannot tell "nothing ran after Deliver", so no commit is recorded (fail-closed).
  if (lostAfter(events, lastIndexOf(events, (e) => e.type === 'sessionStarted')).length > 0) return false;
  // Walk in the reader's order (emission order): after the deliver unit's LAST dispatch, no other unit dispatched.
  // (crew#2016) Any other ord counts, an earlier one too: a rewind that re-runs an earlier phase after the push can
  // commit on the branch as well.
  // (crew#2024 item 4) A reassign cancels the worker out on a unit but does not wait for it (wicked-core#2053): until its
  // `supersededWorkerExited` is logged it may still commit. Each numeric `supersededAttempt` of this run, in ANY life,
  // needs one matching exit logged before Deliver's last dispatch. Not only the current life: core never emits the exit
  // for a worker superseded before a restart, and its shutdown does not reap wrapped workers (core src/event.rs:1587,
  // src/actor.rs:5375, src/execute_wrapped.rs:3010), so such a worker is not known gone.
  const deliverAt = lastIndexOf(events, (e) => {
    const f = e as RecordedEvent & { session?: unknown; ord?: unknown };
    return f.type === 'unitDispatched' && f.session === runId && f.ord === deliver.ord;
  });
  const notKnownGone = new Map<string, number>();
  let deliverSeen = false;
  let otherSinceDeliver = false;
  for (let i = 0; i < events.length; i += 1) {
    const f = events[i] as RecordedEvent & { session?: unknown; ord?: unknown; attempt?: unknown; supersededAttempt?: unknown };
    if (f.session !== runId) continue;
    if (f.type === 'unitReassigned') {
      if (f.supersededAttempt === null) continue; // no worker was out on the unit
      // A missing or non-numeric field is a writer this crew cannot read: not known gone.
      if (typeof f.supersededAttempt !== 'number' || typeof f.ord !== 'number') return false;
      const key = `${f.ord}:${f.supersededAttempt}`;
      notKnownGone.set(key, (notKnownGone.get(key) ?? 0) + 1);
    } else if (f.type === 'supersededWorkerExited') {
      if (i > deliverAt) continue; // gone only after Deliver dispatched: it could have committed after the push
      const key = `${String(f.ord)}:${String(f.attempt)}`;
      const n = notKnownGone.get(key) ?? 0;
      if (n > 1) notKnownGone.set(key, n - 1);
      else notKnownGone.delete(key);
    } else if (f.type === 'unitDispatched' && typeof f.ord === 'number') {
      if (f.ord === deliver.ord) {
        deliverSeen = true;
        otherSinceDeliver = false;
      } else {
        otherSinceDeliver = true;
      }
    }
  }
  return deliverSeen && !otherSinceDeliver && notKnownGone.size === 0;
}

/**
 * The delivered HEAD SHA to attach to a run's terminal-frame delivery record (CS11), or `null`.
 *
 * The PRODUCTION body the server's `deliveredCommit` callback wires — exported so tests exercise
 * THIS code, not a copy of it (cs11-b review P2/tests). Resolves the registered repo root via the
 * injected `repoRootOf`, derives the run branch (`session.run_branch`, else `wicked/<id>`), and
 * reads {@link readDeliveredCommit} over `refs/heads/<branch>`. Returns `null` (record the delivery
 * WITHOUT a commit) when:
 *   - the run has no repo (nothing to read),
 *   - the repo root is unresolved,
 *   - the engine's run log cannot be read (no `eventsOf`, a `null` log, a failed read), or it shows a
 *     later unit dispatched after the deliver unit ({@link noUnitDispatchedAfterDeliver} is false), so
 *     the local branch may no longer be the pushed tip,
 *   - the SHA could not be read,
 *   - (crew#2016) the run log, read again after the SHA, holds a dispatch of this run the first read did not, or
 *     cannot be read: the run was continued while the branch was read, so the SHA may not be the pushed tip.
 * A `null` keeps the run a contributor at join time — reading the commit must never block or distort
 * the delivery record.
 */
export async function deliveredCommitFor(
  view: SessionView,
  repoRootOf: (repoRef: string) => Promise<string | undefined>,
  exec?: DeliveredCommitExec,
  eventsOf?: (runId: string) => Promise<readonly RecordedEvent[] | null>,
): Promise<string | null> {
  const repoRef = view.session.repo_ref;
  if (repoRef == null) return null;
  // P1/correctness: only record the commit while the deliver push is still the branch tip, as the engine's
  // run log says (crew#2008). No log reader, no log, or a failed read: no commit.
  if (eventsOf === undefined) return null;
  let events: readonly RecordedEvent[] | null;
  try {
    events = await eventsOf(view.session.id);
  } catch {
    return null;
  }
  if (!noUnitDispatchedAfterDeliver(view, events)) return null;
  // (crew#2016) The baseline, counted now: a reader that hands back a live array must not move it.
  const dispatchesAtDecision = dispatchCount(events, view.session.id);
  const root = await repoRootOf(repoRef);
  if (root == null) return null;
  const session = view.session as typeof view.session & { run_branch?: string };
  const branch =
    typeof session.run_branch === 'string' && session.run_branch !== ''
      ? session.run_branch
      : `wicked/${view.session.id}`;
  const sha = exec !== undefined
    ? await readDeliveredCommit(root, branch, exec)
    : await readDeliveredCommit(root, branch);
  if (sha === null) return null;
  // (crew#2016) The run may have been continued while the root and the branch were read: a resume, a gate approval,
  // the boot resume or a reassign. Each of those dispatches through the engine's one funnel, which records
  // `unitDispatched` before the unit runs, and a read flushes the log first. So read the log again: any new dispatch of
  // this run since the decision, or a re-read that fails, means the SHA may not be the pushed tip. Record no commit then.
  // Not seen here: a post-hoc `POST /runs/:id/deliver` (no engine dispatch). That route waits for this run's terminal
  // delivery read before its script runs (routes.ts, crew#2016). A dispatch between the caller's view and the first log
  // read is in both reads; the resolver re-reads the view for that ({@link DeliveryResolver}).
  let again: readonly RecordedEvent[] | null;
  try {
    again = await eventsOf(view.session.id);
  } catch {
    return null;
  }
  if (again == null) return null;
  if (dispatchCount(again, view.session.id) !== dispatchesAtDecision || !noUnitDispatchedAfterDeliver(view, again)) return null;
  return sha;
}

/** How many `unitDispatched` frames of `runId` a run log holds (crew#2016). */
function dispatchCount(events: readonly RecordedEvent[] | null, runId: string): number {
  let n = 0;
  for (const e of events ?? []) {
    if (e.type === 'unitDispatched' && (e as RecordedEvent & { session?: unknown }).session === runId) n += 1;
  }
  return n;
}

/**
 * The delivery an APPROVED deliver unit's transcript records, or `null` (nothing to record).
 *
 * The script ends each success path with its own verdict on stdout: the PR URL (`echo "$URL"`) or,
 * on a non-GitHub origin (N1), the `deliver: PUSHED-NO-PR` line. Text before that verdict can be the
 * remote's — `git push` output is echoed, and a hook may print a `/pull/<n>` URL or even a forged
 * marker line (Copilot on crew#734, both directions). So whichever of the two appears LAST is the
 * script's verdict.
 */
export function deliveryRecordFrom(output: string): DeliveryRecord | null {
  const pushed = pushedOnlyFrom(output);
  const url = prUrlFrom(output);
  if (pushed === null) return url === null ? null : { url };
  if (url === null) return { pushed };
  // Only a URL on a LATER line outranks the marker: the marker line itself names the remote, and a
  // forge URL can look like a PR URL (`https://gitlab.example.com/team/pull/9`; Copilot on #734).
  const markerAt = output.lastIndexOf(DELIVER_PUSHED_NO_PR_MARKER);
  const lineEnd = output.indexOf('\n', markerAt);
  const markerLineEnd = lineEnd === -1 ? output.length : lineEnd;
  return output.lastIndexOf(url) >= markerLineEnd ? { url } : { pushed };
}

/**
 * This run's deliver unit, or `null`. The composed id suffix (`<base>:deliver`) is the
 * primary key; the `deliver` catalog entry and crew's deliver-script refusal marker (crew#720 S3) find an
 * operator OVERLAY that carried the deliver phase under its own name — do NOT key on `workflow_id`, which is plain for
 * overlay-carried deliver phases (crew#321).
 */
export function deliverUnitOf(view: SessionView): WorkUnit | null {
  const byId = view.units.find((u) => u.id.endsWith(':deliver'));
  if (byId !== undefined) return byId;
  // crew#720 S3: by STRUCTURE, never by a forge CLI string: the `deliver` catalog entry of a
  // composed plan, or crew's own deliver script under another phase name, recognised by the
  // refusal marker its contract prints (every crew deliver script has carried it since crew#432,
  // so a unit planned before this change, still in flight across the upgrade, is found too —
  // codex on #905). The old `gh pr create` substring tied delivery detection to GitHub's CLI.
  return (
    view.units.find(
      (u) => u.catalog === DELIVER_PHASE_ID || (u.tool_cmd ?? []).some((arg) => arg.includes(DELIVER_PUSH_REJECTED_MARKER)),
    ) ?? null
  );
}

/** What {@link DeliveryResolver} needs from the daemon — injected so the race is pinnable in a test. */
export interface DeliveryResolverDeps {
  /** One run's view as the engine holds it now (`adapter.runView(runId)`; crew#1775: never a fold of the store). */
  viewOf: (runId: string) => Promise<SessionView | undefined>;
  /** The deliver unit's stored transcript (`adapter.workOutput(coreUnitId(runId, unit))`). */
  workOutput: (unitId: string) => Promise<string | null>;
  /** Already on record — the durable `run.delivered` trail / {@link DeliveryIndex}. */
  isDelivered: (runId: string) => boolean;
  /** Write the record: the audit entry FIRST, then the index — the caller owns that order. */
  record: (runId: string, record: DeliveryRecord) => void;
  /**
   * The delivered HEAD commit of this run's branch (CS11), attached to the record when present.
   * Wired to {@link readDeliveredCommit} over the registered repo root + `session.run_branch`
   * (else `wicked/<id>`). Called AFTER {@link deliveryRecordFrom} decided there is a delivery to
   * record, so an unapproved/empty transcript never spends a git read. A throw or `null` records
   * the delivery WITHOUT a commit — reading the SHA must never block the delivery record.
   */
  deliveredCommit?: (view: SessionView) => Promise<string | null>;
  log?: (msg: string) => void;
}

/**
 * The ONE post-terminal `workOutput` read that turns a run's deliver transcript into its
 * `run.delivered` record (crew#321), with the two properties the read path needs (crew#851):
 *
 *  - **one read per run, shared.** Concurrent callers — the terminal-frame handler and a
 *    `GET /runs(/:id)` that lands in the window — await the SAME promise, so the trail is never
 *    written twice and the engine is never asked twice. A run whose read finished (a record, or
 *    an approved deliver unit whose transcript carries none) is `settled` and never re-read;
 *    a read that threw is not settled, so the next caller retries.
 *  - **the window is detectable from the served view.** {@link DeliveryResolver.pending} is true
 *    exactly while a terminal run with a `done` deliver unit has nothing on record and has not
 *    been read: the record the DTO is built from already holds the delivery (the unit's stored
 *    output), only the index lags. The routes await {@link DeliveryResolver.resolve} for such a
 *    view before deriving `delivery`, so `status: completed` and `delivery` come from one
 *    consistent read and the worktree-stat fallback (`'stranded'`) is unreachable for a run that
 *    pushed and opened its PR (0.8.3 release smoke F-SMOKE-003, the macOS leg).
 *
 * Best-effort by construction: `resolve` never throws — a failed read is logged and the field
 * stays absent until the next caller (or a restart's trail replay) heals it.
 */
/** The most a run route waits for an in-window delivery read (see {@link DeliveryResolver.settle}). */
export const READ_PATH_SETTLE_MS = 2_000;

export class DeliveryResolver {
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly settled = new Set<string>();

  constructor(private readonly deps: DeliveryResolverDeps) {}

  /** Is this served view inside the completion window (see the class doc)? */
  pending(view: SessionView): boolean {
    const runId = view.session.id;
    if (this.settled.has(runId) || this.deps.isDelivered(runId)) return false;
    if (view.session.status !== 'completed' && view.session.status !== 'failed') return false;
    const unit = deliverUnitOf(view);
    return unit !== null && unit.status === 'done';
  }

  /** Resolve `runId`'s delivery onto the record — memoized while in flight, once when settled. */
  resolve(runId: string): Promise<void> {
    if (this.settled.has(runId)) return Promise.resolve();
    const running = this.inflight.get(runId);
    if (running !== undefined) return running;
    const job = this.read(runId).finally(() => {
      this.inflight.delete(runId);
    });
    this.inflight.set(runId, job);
    return job;
  }

  /**
   * Resolve every served view still inside the window, waiting at most `waitMs` (crew#851, codex
   * r1 on #859): the request path must stay bounded — the old terminal-frame resolution never
   * touched it — so a slow or hung engine read for one run costs the list at most `waitMs` and
   * that run falls through to its stat-derived label for this poll; the read keeps running and
   * heals the next one. Resolves `true` when every pending read landed within the bound.
   */
  async settle(views: SessionView[], waitMs: number = READ_PATH_SETTLE_MS): Promise<boolean> {
    const pending = views.filter((v) => this.pending(v));
    if (pending.length === 0) return true;
    const all = Promise.all(pending.map((v) => this.resolve(v.session.id))).then(() => true);
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<boolean>((resolveBound) => {
      timer = setTimeout(() => resolveBound(false), waitMs);
      timer.unref();
    });
    try {
      return await Promise.race([all, bound]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** (crew#2016) Does the run still read as `before` did: same status, same cursor, the deliver unit still `done`? */
  private async sameRun(before: SessionView): Promise<boolean> {
    let after: SessionView | undefined;
    try {
      after = await this.deps.viewOf(before.session.id);
    } catch {
      return false;
    }
    if (after === undefined) return false;
    return (
      after.session.status === before.session.status &&
      after.session.unit_ix === before.session.unit_ix &&
      deliverUnitOf(after)?.status === 'done'
    );
  }

  private async read(runId: string): Promise<void> {
    try {
      // Resume/retry re-terminals: already resolved once, and a terminal run's PR URL never
      // changes — never re-read, never double-write the trail.
      if (this.deps.isDelivered(runId)) {
        this.settled.add(runId);
        return;
      }
      const view = await this.deps.viewOf(runId);
      if (view === undefined) return;
      const unit = deliverUnitOf(view);
      // Only an APPROVED deliver unit carries a delivery claim: a rejected one's output (were
      // any stored) can contain a PR URL from a step that gh completed before a later
      // re-derivation refused to report the delivery (core/deliver.ts step f).
      if (unit === null || unit.status !== 'done') return;
      const output = await this.deps.workOutput(coreUnitId(runId, unit));
      // A `done` unit always has a stored work_output (`unit-output.ts`); `null` here is a store
      // that has not shown it yet, not an empty transcript — leave the run unsettled so the next
      // poll re-reads (one bounded engine read per poll, for an abnormal run only; codex r2 on #859).
      if (output === null) return;
      // A PR URL, or (N1) a push-only delivery to an origin gh cannot resolve to GitHub — a
      // delivery too, so the run reads `delivery: 'pushed'` and never `'stranded'`.
      const record = deliveryRecordFrom(output);
      if (record !== null) {
        // CS11: attach the delivered HEAD SHA (read separately — the transcript names the PR, not
        // the commit). A throw or `null` records the delivery WITHOUT a commit: the review-change
        // join treats an absent commit as "could not be read" and keeps the run a contributor, so
        // a git fault here never blocks the delivery record and never silently drops an author.
        let commit: string | null = null;
        if (this.deps.deliveredCommit !== undefined) {
          try {
            commit = await this.deps.deliveredCommit(view);
            // (crew#2016) A dispatch between this view and the commit read's first log read sits in both of its log
            // reads. The run itself shows it: a continuation flips the status, moves the cursor or rewinds Deliver.
            // Any change, or a view that cannot be read: the delivery is recorded without a commit.
            if (commit !== null && !(await this.sameRun(view))) commit = null;
          } catch (err) {
            this.deps.log?.(
              `[runs] delivered-commit read for ${runId} failed (record kept without a commit): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            commit = null;
          }
        }
        this.deps.record(runId, commit !== null ? { ...record, commit } : record);
      }
      // Settled only once the whole read — transcript AND record — landed: a `done` deliver
      // unit's transcript is final, but a record write that threw (codex r1 on #859) must leave
      // the run unsettled so the next caller retries instead of serving a stat label forever.
      this.settled.add(runId);
    } catch (err) {
      this.deps.log?.(
        `[runs] delivery resolution for ${runId} failed (field absent until restart replays the trail): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/**
 * Is this a `failed` run whose ONLY failure was a recoverable deliver LIFT failure (crew#418)?
 *
 * The deliver phase is the LAST phase, so a rejected deliver unit whose `denial_reason` carries
 * the deliver script's {@link DELIVER_LIFT_CONFLICT_MARKER} — with EVERY non-deliver unit still
 * `done` — means the run's WORK is complete and committed on its `wicked/<id>` branch: only the
 * lift into origin could not complete (a rebase conflict the changelog union merge could not
 * clear, or the engine's own lift conflict). A push the REMOTE refused no longer carries the marker
 * (N4): it parks at the engine's deliver-refusal gate instead. The engine reports the run `failed` because a Tool phase exited
 * non-zero; crew reinterprets THIS shape on the wire as `completed` + `delivery: 'stranded'`
 * (recoverable via `POST /runs/:id/deliver`) — the same wire-derivation posture as `delivery`
 * itself, leaving the engine's durable `failed` record untouched. The deliver unit stays
 * `rejected` with its marker-bearing `denial_reason`, so WHY it stranded is still on the wire.
 *
 * FALSE — the run stays `failed` — for every genuine failure, because each misses a condition:
 *   - a rejected NON-deliver unit (a build/test/work phase failed) — `some(rejected)` guard;
 *   - a deliver rejection WITHOUT the marker: a spawn/infra fault (the crew#400 posture), a
 *     `gh` failure, nothing-to-deliver, or a wrong-worktree-branch refusal — the marker is the
 *     deliver script's own authority on WHY it refused, so crew never guesses from git's output;
 *   - a repo-less run (nothing to strand), or any non-`failed` status.
 */
export function isDeliverConflictStranded(view: SessionView): boolean {
  if (view.session.status !== 'failed') return false;
  if (view.session.repo_ref == null) return false;
  const deliver = deliverUnitOf(view);
  if (deliver === null || deliver.status !== 'rejected') return false;
  // A rejected unit that is NOT the deliver phase = a genuine work/build/test failure, not a
  // clean run whose only casualty was the lift.
  if (view.units.some((u) => u.id !== deliver.id && u.status === 'rejected')) return false;
  // (crew#739) A nonce-bearing script is judged ONLY on its trusted sentinel: `stranded` is a
  // strand; any other verdict, or none at all, is not (fail closed — it stays `failed`).
  const trusted = trustedDeliverOutcome(deliver.tool_cmd, deliver.denial_reason ?? '');
  if (trusted !== undefined) return trusted === 'stranded';
  // Legacy script (no nonce): the LAST marker decides (codex review of N4): a refused push whose
  // remote echoed the lift marker is still a refused push, never a liftable strand.
  return lastDeliverMarker(deliver.denial_reason ?? '') === DELIVER_LIFT_CONFLICT_MARKER;
}

/** crew#762: the audit action a post-hoc delivery ATTEMPT records before it runs — the durable "it was asked for". */
export const DELIVER_REQUESTED_ACTION = 'run.deliver_requested';

export class DeliveryIndex {
  private readonly runToUrl = new Map<string, string>();
  /** crew#762: runs a post-hoc delivery was attempted for (`run.deliver_requested`), whatever came of it. */
  private readonly requested = new Set<string>();
  /** N1: runs whose deliver phase pushed the branch and could open no PR (a non-GitHub origin). */
  private readonly runToPushed = new Map<string, PushedOnlyDelivery>();
  /** CS11: the delivered HEAD commit of each run's branch (40-hex), from the entry that decides the
   *  run. The review-change join reads it via {@link commitFor} to ask whether a candidate run is an
   *  ancestor of the reviewed head. Absent for runs delivered before CS11 landed. */
  private readonly runToCommit = new Map<string, string>();
  /** (wicked-core#850 EX-04) How a post-hoc delivery was assured — `verified: false` and its trees. */
  private readonly runToAssurance = new Map<string, DeliveryAssurance>();

  /**
   * Load deliveries from EVERY `run.delivered` entry in the trail — exhaustively, not capped
   * (BRIEF-UX-002 C5, the same defect class as `RetryIndex.hydrate`: a durable record must
   * not vanish because 1000+ newer writes landed on top of it). The trail answers newest
   * first, so the FIRST entry seen per run wins; older entries for the same run are
   * superseded and skipped. Still best-effort, like its siblings; cost is one full-file scan
   * at boot. (Third exhaustive trail scan at boot, after RetryIndex and GuidanceIndex — a
   * FOURTH should trigger consolidating them into one pass, per crew#321.)
   */
  async hydrate(audit: AuditLog, log?: (msg: string) => void): Promise<void> {
    try {
      // `decided`: the run's record is settled (a PR URL, or a malformed newest write).
      // `pushedOnly`: the newest entry was a push-only record (N1) — still open to an OLDER PR URL,
      // because a recorded PR always outranks a push (the same precedence `setPushed` keeps live;
      // codex review of N1). A malformed entry OLDER than a push changes nothing.
      const decided = new Set<string>();
      const pushedOnly = new Set<string>();
      for (const entry of await audit.readAll({ action: 'run.delivered' })) {
        if (typeof entry.runId !== 'string') continue;
        if (decided.has(entry.runId)) continue;
        const url = entry.detail?.['url'];
        if (typeof url === 'string' && url !== '') {
          decided.add(entry.runId);
          this.runToPushed.delete(entry.runId);
          this.runToUrl.set(entry.runId, url);
          // CS11: the commit rides the SAME entry that decides the run (cs11-b review P2/contract).
          // This URL entry is the decider (a URL outranks a push, even an OLDER URL over a newer
          // push-only entry), so its commit is authoritative: set it when valid, otherwise DELETE
          // any commit a newer push-only entry left in `runToCommit` for this run — a PR must never
          // be paired with a push-only entry's SHA. Absent/malformed here means no commit on record.
          const commit = entry.detail?.['commit'];
          if (typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)) this.runToCommit.set(entry.runId, commit);
          else this.runToCommit.delete(entry.runId);
          const assurance = entry.detail?.['assurance'];
          if (isDeliveryAssurance(assurance)) this.runToAssurance.set(entry.runId, assurance);
          continue;
        }
        if (pushedOnly.has(entry.runId)) continue;
        const pushed = entry.detail?.['pushed'] as { branch?: unknown; remote?: unknown } | undefined;
        if (
          pushed !== undefined &&
          pushed !== null &&
          typeof pushed.branch === 'string' &&
          pushed.branch !== '' &&
          typeof pushed.remote === 'string'
        ) {
          pushedOnly.add(entry.runId);
          this.runToPushed.set(entry.runId, { branch: pushed.branch, remote: pushed.remote });
          // CS11: same newest-entry-decides rule as the url path. Guarded by `pushedOnly`, so a
          // push's commit never overwrites one already taken from a newer url entry for this run.
          if (!this.runToCommit.has(entry.runId)) {
            const commit = entry.detail?.['commit'];
            if (typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit)) this.runToCommit.set(entry.runId, commit);
          }
          const assurance = entry.detail?.['assurance'];
          if (isDeliveryAssurance(assurance)) this.runToAssurance.set(entry.runId, assurance);
          continue;
        }
        // Newest entry decides, even when malformed — a corrupt newest write never resurrects an
        // older one (the #312 rule).
        decided.add(entry.runId);
      }
      // Redelivery advances the lease without changing the original assurance. Replay the
      // exact old→new chain oldest first; a malformed or unrelated audit row cannot move it.
      for (const entry of (await audit.readAll({ action: 'run.redelivered' })).reverse()) {
        if (typeof entry.runId !== 'string') continue;
        const detail = entry.detail;
        const next = detail?.['new'];
        if (detail?.['url'] === this.urlFor(entry.runId)
          && detail?.['old'] === this.commitFor(entry.runId)
          && typeof next === 'string' && /^[0-9a-f]{40}$/.test(next)) {
          this.runToCommit.set(entry.runId, next);
        }
      }
      // crew#762: every post-hoc attempt on record (one more ~20 ms filtered scan, same try).
      for (const entry of await audit.readAll({ action: DELIVER_REQUESTED_ACTION })) {
        if (typeof entry.runId === 'string') this.requested.add(entry.runId);
      }
    } catch (err) {
      log?.(
        `[runs] delivery-index hydrate failed (prior runs read as undelivered until restart): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /** Record the run's delivered PR URL (idempotent — the newest write wins) and, for a post-hoc
   *  delivery, how it was assured (EX-04). `commit` (CS11) is the delivered HEAD SHA when known. */
  set(runId: string, url: string, assurance?: DeliveryAssurance, commit?: string): void {
    this.runToPushed.delete(runId);
    this.runToUrl.set(runId, url);
    // The newest delivery decides the commit too: one recorded without a commit (an unreadable branch) clears an
    // older SHA, so the review-change join never proves non-membership from a stale head (it keeps the run instead).
    if (commit !== undefined) this.runToCommit.set(runId, commit);
    else this.runToCommit.delete(runId);
    if (assurance !== undefined) this.runToAssurance.set(runId, assurance);
    else this.runToAssurance.delete(runId);
  }

  /** How the run's recorded delivery was assured (EX-04) — set for a post-hoc delivery only. */
  assuranceFor(runId: string): DeliveryAssurance | undefined {
    return this.runToAssurance.get(runId);
  }

  /** Record a PUSH-ONLY delivery (N1). A recorded PR URL is never downgraded by it. `commit` (CS11)
   *  is the delivered HEAD SHA when known. */
  setPushed(runId: string, pushed: PushedOnlyDelivery, assurance?: DeliveryAssurance, commit?: string): void {
    if (this.runToUrl.has(runId)) return;
    this.runToPushed.set(runId, pushed);
    if (commit !== undefined) this.runToCommit.set(runId, commit);
    else this.runToCommit.delete(runId);
    if (assurance !== undefined) this.runToAssurance.set(runId, assurance);
  }

  /** The recorded push-only delivery for this run, or `undefined` (N1). */
  pushedFor(runId: string): PushedOnlyDelivery | undefined {
    return this.runToPushed.get(runId);
  }

  /** crew#762: record that a post-hoc delivery was attempted for this run (the audit entry is the caller's). */
  markRequested(runId: string): void {
    this.requested.add(runId);
  }

  /** crew#762: was a post-hoc delivery attempted for this run (recorded, whatever its outcome)? */
  wasRequested(runId: string): boolean {
    return this.requested.has(runId);
  }

  /** Did this run deliver at all — a PR on record OR a pushed branch on record? */
  isDelivered(runId: string): boolean {
    return this.runToUrl.has(runId) || this.runToPushed.has(runId);
  }

  /**
   * The recorded PR URL for this run, or `undefined` — the fact {@link deliveryStateOf} turns
   * into the wire's `delivery: 'delivered'` + `deliverUrl` (api-types 0.18.0; the 0.11.0 object
   * spelling `{ kind: 'pull_request', url }` is gone from the wire, crew#393).
   */
  urlFor(runId: string): string | undefined {
    return this.runToUrl.get(runId);
  }

  /** CS11: the delivered HEAD commit of this run's branch (40-hex), or `undefined` — the fact the
   *  review-change join (`api/review-change.ts`) feeds `git merge-base --is-ancestor` to decide
   *  whether a candidate run actually contributed to the change under review. */
  commitFor(runId: string): string | undefined {
    return this.runToCommit.get(runId);
  }
}

/** A trail-read `DeliveryAssurance` (the `run.delivered` entry's `detail.assurance`), shape-checked. */
function isDeliveryAssurance(v: unknown): v is DeliveryAssurance {
  if (typeof v !== 'object' || v === null) return false;
  const a = v as Record<string, unknown>;
  return typeof a['verified'] === 'boolean' && (a['via'] === 'post_hoc' || a['via'] === 'deliver_lift');
}

/**
 * crew#755: what a launch with neither a workflow nor a plan ran, in the `POST /runs` 201 body.
 * The engine's free-text planner makes ONE unit, the brief verbatim (wicked-core D-11).
 */
export const FREE_TEXT_NOTICE =
  'No workflow or plan was named, so this run uses the engine\'s free-text planner: one step, the brief verbatim, ' +
  'with no phases, no checks and no delivery. To have work done and checked, name a workflow (GET /workflows) or a plan.';

/**
 * crew#755: a COMPLETED free-text run with no repo and no write root of its own had nowhere to
 * change anything — no worktree, no declared root — so whatever it did, it did in TEXT: nothing was
 * changed, checked or delivered. `'text_only'` says exactly that, true by construction; it does not
 * claim the text was empty (a free-text answer can be useful), so `delivery` is left as it is.
 * `undefined` for every other run. Pure.
 */
export function freeTextOutcome(view: SessionView): 'text_only' | undefined {
  const s = view.session;
  if (s.status !== 'completed' || s.repo_ref != null || (s.extra_write_roots ?? []).length > 0) return undefined;
  return runIdentityOf(view).kind === 'free_text' ? 'text_only' : undefined;
}
