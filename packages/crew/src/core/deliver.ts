/**
 * The first-class deliver phase (crew#293) — a run opens its own PR, opt-in.
 *
 * Productizes the operator-side `feature-pr` overlay proven during the DES-MERGE-001 campaign:
 * a Tool phase appended after the workflow's last phase that COMMITS the run's work, pushes the
 * run's branch and opens a PR via `gh`. What was data on one machine becomes a launch option
 * (`deliver: "pr"` on `POST /runs`), composed PER RUN — the shared workflow def is never mutated.
 *
 * Field-proven hardening, replicated here:
 *  (a) the branch is derived from the run worktree's basename (`wicked/<run-id>`), falling back
 *      to the current branch when that ref does not exist;
 *  (b) the script REFUSES to push `main`/`master` (or an empty/detached branch name) — the
 *      deliver phase only ever pushes run branches;
 *  (b2) with the engine's `WICKED_DELIVER_VERIFIED_BASE` pin set (wicked-core#431 / #433: the
 *      remote-tip commit the engine lifted the work onto and re-verified against), it REFUSES —
 *      before staging anything — when origin's default branch no longer resolves to that commit
 *      after its own fetch ({@link DELIVER_BASE_MOVED_MARKER}): a base that moved past the verified
 *      one is re-verified by the engine's retry, never rebased past by this script;
 *  (b3) the crew#426 preflight (lockfile re-sync + codegen) runs AFTER the engine's verification;
 *      when it changes the worktree, an engine-driven delivery REFUSES and names the files
 *      ({@link DELIVER_PREFLIGHT_CHANGED_MARKER}) — a post-hoc lift ({@link DELIVER_POSTHOC_ENV})
 *      keeps the regeneration and says so;
 *  (c) it STAGES AND COMMITS the run's work, then rebases onto origin's default branch before
 *      pushing. A conflict whose conflicted paths are ALL `CHANGELOG.md` is union-merged (both
 *      sides' additive lines kept) and the rebase continues — the crew#418 collision magnet, made
 *      to just deliver; ANY other conflict aborts the rebase (pushing nothing) and exits carrying
 *      {@link DELIVER_LIFT_CONFLICT_MARKER}, which crew reads as a recoverable STRAND, never a
 *      pushed conflicted tree;
 *  (d) `git push -u origin <branch>` — every rejected push carries the recovery marker. The run
 *      work is already committed locally, so an operator can repair auth/transport and retry;
 *  (e) `gh pr create --head <branch> --title … --body-file …`, with gh's output and exit status
 *      captured SEPARATELY so a gh failure fails the phase carrying gh's own message. The title
 *      and body are COMPOSED FROM THE RUN (crew#524 / F-3R2-014, `core/deliver-text.ts`): the
 *      script asks the daemon that launched it (`POST /deliver/text`, crew#1885, with the read key
 *      in the 0600 file its script names, `core/deliver-key.ts`, never a value on its command line) for the text derived from the persisted run record — intent,
 *      `Fixes #N`, run link, phases + seats + gate outcomes, repo checks with exit codes, the
 *      evaluator verdict, the assurance lines — and refuses, nothing pushed, when that daemon
 *      cannot answer; the same composer's launch-time text (embedded in the script) is used only
 *      when no daemon origin was known. The
 *      commit the phase makes for uncommitted work carries that same text (`git commit -F`), so
 *      ITS subject is the PR title; a run that committed incrementally keeps its own commits;
 *  (f) the PR URL is the last line of the phase output.
 *
 * One deliberate change from the field version: NO gh account is baked into crew code (the
 * overlay guarded a personal account). Instead the push identity is CONFIGURED (the deliver
 * identity setting, the repository's pin, or the `GH_ACCOUNT` env var) and chosen PER COMMAND
 * (crew#940): on a github.com origin the script reads that account's own token from gh's keyring
 * and hands it to its gh calls and its git fetch/push alone, so gh's machine-wide active account
 * never decides who pushes; an exported `GH_TOKEN` wins, and one that authenticates as another
 * login is refused. It is disclosed on the deliver gate card and never switched at push time.
 * Unset ⇒ whatever gh holds, said aloud.
 *
 * REVISION mode (DES-L9 / crew#550, `POST /runs {revisesPr}`): the run was based on an OPEN pull
 * request's head branch; the script pushes `wicked/<run>` onto `refs/heads/<that branch>` (the PR
 * gains exactly the run's commits — no rebase onto the default branch, no `gh pr create`), proves
 * the remote tip, comments the run record on the PR and prints the PR's URL last. A head that moved
 * or vanished since the run based on it is REFUSED before anything is staged (no LIFT-CONFLICT
 * marker — a re-push cannot succeed; the operator launches a new revision or rebases by hand).
 *
 * Merge stays human: the phase opens the PR, never merges it.
 *
 * ## crew#317 — "pushed an empty branch and reported success"
 *
 * Run `d1bc72c2` (wicked-studio) delivered nothing while reporting `completed`. The persisted
 * unit is the evidence, and it names the cause precisely. Its `tool_cmd` was NOT this script —
 * it was the operator's hand-written `feature-pr` OVERLAY def, which begins `set -e` with **no
 * `pipefail`**, so `gh pr create … | tail -1` reported `tail`'s status (0) and the phase passed
 * with gh's error text where the PR URL belongs:
 *
 * ```text
 * could not compute title or body defaults: could not find any commits between origin/main and
 * wicked/d1bc72c2-…
 * ```
 *
 * So the masking mechanism the issue hypothesised is real, but it belonged to the overlay, not
 * here: `pipefail` IS in force for this executor (it is line 1 of this script, `bash -lc` runs it
 * verbatim, and core's `run_tool_cmd` maps any non-zero exit to `StepStatus::Failed`). The three
 * defects this script genuinely shared with the overlay are fixed below:
 *
 *  1. **No commit.** Agents write files and do not commit, so the pushed branch equalled the
 *     default branch. The script now stages and commits the run's work itself, and REFUSES to
 *     push when there is nothing to deliver.
 *  2. **A masked result.** `| tail -1` discarded everything gh said except one line and made the
 *     phase's verdict depend on a pipe option. gh's output and status are now captured
 *     separately, and success is re-derived from a real PR URL rather than from an exit code.
 *  3. **Ungoverned.** The phase shipped `verified_evidence: false` / `validator_pin: null`, so
 *     nothing re-derived what it claimed. It now declares `verified_evidence: true` — see
 *     {@link deliverPrPhase}.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { devNull } from 'node:os';
import type { GitIdent } from '../setup/known.js';
import { childEnvWithBootEstateDb } from './governance-store.js';
import { DELIVER_KEY_FILE_VAR, mintDeliverKey } from './deliver-key.js';
import { ADO_RAW_ENV, FSMONITOR_OFF_PARAMETER, gitChildEnv, withAdoCredential } from './exec.js';
import type { PhaseDef, WorkflowDef } from './types.js';
import { ADO_HELPER_JS } from './ado-deliver-helper.js';
import { prChecksJs } from './pr-checks-helper.js';
import { GLAB_ENV_TOKENS, glabChildEnv } from './glab-env.js';
import { ADO_CONNECTION_REF, ADO_CREDENTIALS_MISSING_WHY, ADO_PAT_ENV, ADO_SP_ENV, DELIVER_CREDENTIALS_MISSING_MARKER, adoRepoOf, type AdoConnection, type AdoRepo, type DeliverCredentials } from './deliver-credentials.js';
import { DELIVER_ADAPTERS, deliverAdapterFor, type GlabExec } from './deliver-adapters.js';
import { codeHalfOf, unknownForgeHostOf, type ForgeHost } from './providers.js';
import { DELIVER_NOT_SHIPPED_HEADING, DELIVER_STRANDED_SENTINEL, ENV_TEMPLATE_SAFE_LINE_ERE, HOME_SLUG_SEGMENT_ERE, SCRATCH_DIRS, SEAT_TEMP_DIR_ERE, TOOL_ARTIFACT_DIRS } from './deliver-exclusions.js';
import {
  adoWorkItemIds,
  composeEmbeddedDeliverText,
  factsFromWorkflow,
  framedDeliverText,
  runUrlFor,
  configuredPublicOrigin,
  commitSubject,
  urlPathSegment,
  type DeliverTextFacts,
} from './deliver-text.js';

/**
 * The content-address of wicked-core's built-in evidence floor (`builtin_floors::EVIDENCE_FLOOR_PIN`,
 * criterion "the run left a change in its worktree (done is re-derived from the diff, never
 * asserted)"). Carried explicitly on every phase crew composes or mirrors that declares
 * `verified_evidence` or writes code: since wicked-core#414 the engine judges a def AS AUTHORED at
 * registration — it REFUSES an `executes_code` agent phase with no pin and no human gate, and a
 * `verified_evidence` phase with no pin — so nothing is armed on crew's behalf any more.
 *
 * Duplicating a hash is a real cost, paid because the alternative is worse: a `null` here would
 * be a refused registration for every deliver-composed run. The floor is seeded on core's plan
 * path (`pre_distribute`), so this pin always resolves without a provision/approve step. The drift
 * guards in `tests/armed-workflow-served.test.ts` and `tests/deliver-phase.test.ts` fail loudly on
 * a developer machine the moment core's value moves.
 */
export const EVIDENCE_FLOOR_PIN = 'e2e7af1db9e48454';

/** The id of the appended phase — also the collision probe when a def already delivers. */
export const DELIVER_PHASE_ID = 'deliver';

/**
 * The sentinel the deliver script prints when the RUN'S WORK has been committed but its LIFT did
 * not complete (crew#418): a rebase onto the remote default branch hit a conflict outside the
 * changelog. The work is safe on its `wicked/<id>` branch; an operator resolves the collision and
 * retries delivery. A push the REMOTE refused is not a lift collision and carries
 * {@link DELIVER_PUSH_REJECTED_MARKER} instead (N4).
 *
 * crew keys the "stranded, recoverable" reinterpretation on this EXACT substring appearing in
 * the deliver unit's `denial_reason` (which carries the head+TAIL excerpt of the script's
 * output, and the marker is always the script's last line — see {@link isDeliverConflictStranded}
 * in `api/delivery-index.ts`). The script's OTHER loud refusals — wrong worktree branch, nothing
 * to deliver, `gh` failure — and a spawn/infra failure deliberately OMIT the marker, so they stay
 * terminal run failures exactly as before (the crew#400 refusal-vs-infra posture).
 */
export const DELIVER_LIFT_CONFLICT_MARKER = 'deliver: LIFT-CONFLICT';

/**
 * The sentinel the deliver script prints LAST when the REMOTE REFUSED the push after the run's work
 * was committed and its lift came out clean (N4, ship re-proof): a pre-receive hook, a protected
 * ref, an auth 403, a transport failure, or a non-fast-forward on the run branch. It used to carry
 * {@link DELIVER_LIFT_CONFLICT_MARKER}, which mislabelled a refusal as a lift collision — the lift
 * read `unchanged` — and, because the engine EXEMPTS that marker from its deterministic
 * deliver-refusal arm, sent the failure to the LLM triage judge, which re-ran the push once with no
 * gate. Without the lift marker the failure takes the engine's deterministic arm: the run parks at
 * an `escalation` gate on the deliver unit, and nothing is pushed again until a human approves.
 * The untracked recovery sentinel ({@link DELIVER_STRANDED_SENTINEL}) still keeps the worktree.
 */
export const DELIVER_PUSH_REJECTED_MARKER = 'deliver: PUSH-REJECTED';

/**
 * crew#1623: the PR is open and pushed, but a REQUIRED check on it is red (verdict `checks_failed`)
 * or has no conclusion (`checks_unknown`: still pending at the timeout, or unreadable). Both END the
 * script's output as the last line and exit non-zero, so the run parks at the deliver-refusal gate
 * (not done); a power run's red verdict is also sent back to Build (wicked-core). The DETAIL marker
 * heads the findings block (failing job names and log tails) that the send-back carries.
 */
export const DELIVER_PR_CHECKS_FAILING_MARKER = 'deliver: PR CHECKS FAILING';
export const DELIVER_PR_CHECKS_UNKNOWN_MARKER = 'deliver: PR CHECKS UNKNOWN';
export const DELIVER_PR_CHECKS_DETAIL_MARKER = 'deliver: PR CHECKS DETAIL';
/** How long the deliver phase waits for pending required checks, seconds (env, read by the script). */
export const DELIVER_CHECKS_TIMEOUT_ENV = 'WICKED_DELIVER_CHECKS_TIMEOUT_SECS';
/** Default wait: 45 minutes. */
export const DELIVER_CHECKS_TIMEOUT_DEFAULT_SECS = 2700;
/** The checks wait in seconds under `env`: the ONE setting the script's helper and the post-hoc lift's process bound both read. */
export function deliverChecksTimeoutSecs(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env[DELIVER_CHECKS_TIMEOUT_ENV];
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DELIVER_CHECKS_TIMEOUT_DEFAULT_SECS;
}
/** How often the checks are re-read, seconds (env). */
export const DELIVER_CHECKS_POLL_ENV = 'WICKED_DELIVER_CHECKS_POLL_SECS';

/**
 * The machine line the deliver script prints LAST on a successful PUSH-ONLY delivery (N1, the half
 * of F2 that did not hold): the branch is on the remote, and no pull request was opened because gh
 * could not resolve the origin to a GitHub repository. `deliver: PUSHED-NO-PR <branch> <remote>` —
 * the branch has no spaces (git forbids them in a ref), and the remote is the rest of the line.
 * The daemon reads it from the APPROVED deliver unit's output ({@link pushedOnlyFrom}) into the
 * durable `run.delivered` record, so the run reads `delivery: 'pushed'` instead of `'stranded'`.
 */
export const DELIVER_PUSHED_NO_PR_MARKER = 'deliver: PUSHED-NO-PR';

/**
 * (crew#739) The TRUSTED terminal sentinel: every exit of the deliver script prints exactly one
 * `deliver: OUTCOME <nonce> <verdict>` line, from its EXIT trap. The nonce is minted per
 * composition and written into the script text as `DELIVER_NONCE=<hex>` (so it rides the unit's
 * `tool_cmd`, which the engine and crew already hold); a remote never sees the script, only the
 * branch, so a pre-receive hook cannot echo a sentinel with the right nonce. The engine
 * (wicked-core#807, `deliver_lift.rs`) and crew (`trustedDeliverOutcome`) classify a nonce-bearing
 * deliver ONLY on that line; a missing sentinel reads `failed` (fail closed), never `stranded`.
 */
export const DELIVER_OUTCOME_MARKER = 'deliver: OUTCOME';
/** The script variable carrying the nonce ({@link DELIVER_OUTCOME_MARKER}). */
export const DELIVER_NONCE_VAR = 'DELIVER_NONCE';
/** The verdicts the sentinel carries. `stranded` is the post-hoc-liftable LIFT-CONFLICT class. */
export type DeliverOutcome = 'pr' | 'pushed' | 'rejected' | 'stranded' | 'failed' | 'checks_failed' | 'checks_unknown';
/** A fresh 16-byte hex nonce for one script composition. */
export function mintDeliverNonce(): string {
  return randomBytes(16).toString('hex');
}

/** What a push-only delivery left on the record: the branch, and the remote it is on. */
export interface PushedOnlyDelivery {
  branch: string;
  /** The origin's push URL, with any `user[:password]@` userinfo removed. */
  remote: string;
}

/** A remote URL with its userinfo removed — `https://tok@host/r` → `https://host/r`. A scp-like
 *  `git@host:path` keeps its user (it names an SSH login, not a secret). */
export function remoteWithoutUserinfo(url: string): string {
  return url.trim().replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^@/]*@/, '$1');
}

/**
 * The push-only delivery a deliver transcript records, or `null`. The LAST
 * {@link DELIVER_PUSHED_NO_PR_MARKER} line wins. Whether it outranks a PR URL in the same transcript
 * is decided by position in `deliveryRecordFrom` (`api/delivery-index.ts`): the script's verdict is
 * the last of the two, and anything earlier may be the remote's echo.
 */
export function pushedOnlyFrom(text: string): PushedOnlyDelivery | null {
  let found: PushedOnlyDelivery | null = null;
  for (const line of text.split('\n')) {
    const m = /^deliver: PUSHED-NO-PR (\S+) (.+)$/.exec(line.trimEnd());
    if (m !== null) found = { branch: m[1]!, remote: remoteWithoutUserinfo(m[2]!) };
  }
  return found;
}

/** What the script carries for its PR/commit text (crew#524). All optional: the bare script still
 *  composes a title and a body from the intent alone. */
export interface DeliverScriptOptions {
  /** The run this script delivers; names the run in the fallback text. */
  runId?: string;
  /** Everything known when the script was composed — the embedded fallback is built from it.
   *  Defaults to the intent + run id alone (no workflow, no phases). */
  facts?: DeliverTextFacts;
  /** The launching daemon's own origin (`http://127.0.0.1:7701`). When set, the script first asks
   *  it for the run-derived text; unset (or unreachable) ⇒ the embedded fallback. */
  apiOrigin?: string | null;
  /** DES-L9 / crew#550 — REVISION mode: the open pull request this run revises. The script pushes
   *  `wicked/<run>` onto `refs/heads/<headRef>` (the PR gains exactly the run's commits), proves the
   *  remote tip, comments the run record on the PR and prints `url` last; no `gh pr create`. */
  revisesPr?: RevisedPullRequest | null;
  /** The daemon's configured push identity (the `deliverIdentityLogin` setting, else
   *  `GH_ACCOUNT`) for the gate card; `null` = unset. */
  ghAccount?: string | null;
  /** Whether `GH_TOKEN` is exported in the daemon environment — presence only, never the value. */
  ghTokenPinned?: boolean;
  /** (F2) The repo's `git remote get-url origin`, read at compose time so the deliver GATE CARD
   *  says what will actually happen. `undefined`/`null` ⇒ it could not be read (the card keeps the
   *  generic sentence); `''` ⇒ read, and the repository has NO `origin` remote. The script asks git
   *  itself where to push at delivery time; the one thing it takes from here is the github.com
   *  `owner/repo` the card names, as `gh pr create --repo` (R1), so the PR opens where the operator
   *  consented to. */
  originUrl?: string | null;
  /** (crew#549) The DELIVER IDENTITY from system settings (`deliverIdentityLogin`) — the login the
   *  push must run as, baked into the script so the refusal holds even when the daemon was started
   *  without `GH_ACCOUNT` exported. A token is NEVER carried here (or anywhere in the settings):
   *  the credential stays in gh's keyring or in `GH_TOKEN`. `null`/absent ⇒ `GH_ACCOUNT` decides.
   *  Refused at compose time when it is not a GitHub login, so nothing unsafe is spliced. */
  deliverIdentity?: string | null;
  /** crew#1471: require the author and committer emails to match the push login's GitHub noreply address. */
  deliverAuthorNoreply?: boolean;
  /** (crew#737) Where the configured identity came from, for the gate card: the repository's own
   *  pin (`deliverIdentityByRepo`) or the daemon-wide setting. Absent ⇒ the daemon-wide setting. */
  deliverIdentitySource?: 'repo' | 'setting';
  /** (crew#739) The sentinel nonce (16-64 hex digits). Absent ⇒ a fresh one per composition; a
   *  test passes one to read the sentinel deterministically. Refused at compose time otherwise. */
  nonce?: string;
  /** (crew#1885) The read key file the script names (`core/deliver-key.ts`). Absent ⇒ one is minted for this
   *  composition whenever a daemon origin is known; a post-hoc delivery mints its own to grant and drop it. */
  keyFile?: string;
  /** (crew#720) The Azure DevOps repository this delivery goes to. Absent ⇒ derived from
   *  `originUrl` ({@link adoRepoOf}); a test passes one to point the push and the REST calls at a
   *  local git server and a mocked API. `null` ⇒ not an Azure DevOps delivery. */
  adoTarget?: AdoRepo | null;
  /** (crew#720) The provider credential preflight read at compose time, for the gate card. */
  credentials?: DeliverCredentials | null;
  /** (crew#2105) The Azure DevOps connection for the origin's organization (core/ado-connection.ts): its credential's
   *  REFERENCE is baked into the script and resolved by the helper when it mints the header; the environment's credential
   *  is the fallback. Absent/`null` = none. Refused at compose time unless the reference is one the helper reads. */
  adoConnection?: AdoConnection | null;
  /** (crew#1667) The author and committer git resolves in the registered repository, read once
   *  at compose (the run worktree shares its config and does not exist yet). The c1 commit is made
   *  with exactly them and the card names the author. `null` = none could be resolved (the card
   *  says so; git decides at commit time); absent = not read (no sentence, e.g. a post-hoc delivery). */
  commitIdents?: { author: GitIdent; committer: GitIdent } | null;
  /** (crew#2011) The operator-declared forge hosts (`forgeHosts` setting), read at compose time: an origin on one of
   *  them routes to that host's adapter (DES-2011 §3.2). Absent ⇒ none declared. (crew#2032) `null` ⇒ UNKNOWN (the
   *  settings could not be read): a delivery to a host the built-in table does not name refuses before staging. */
  forgeHosts?: readonly ForgeHost[] | null;
}

/**
 * (crew#737) The configured push identity for a launch on `repoRef`: the repository's own pin
 * (`deliverIdentityByRepo[repoRef]`) wins over the daemon-wide `deliverIdentityLogin`; `''` when
 * neither is set (then `GH_ACCOUNT`, else the CLI's active account). Pure.
 */
export function deliverIdentityFor(
  settings: { deliverIdentityLogin?: string | undefined; deliverIdentityByRepo?: Record<string, string> | undefined },
  repoRef: string | null | undefined,
): { login: string; source: 'repo' | 'setting' } {
  const pinned = repoRef !== null && repoRef !== undefined ? settings.deliverIdentityByRepo?.[repoRef] : undefined;
  if (typeof pinned === 'string' && pinned.trim() !== '') return { login: pinned.trim(), source: 'repo' };
  return { login: (settings.deliverIdentityLogin ?? '').trim(), source: 'setting' };
}

/** (crew#940) The push identity a delivery pins: the configured login (the repository's pin or the
 *  setting), else `GH_ACCOUNT`; `null` = none. Pure over `env`. */
export function pushIdentityOf(configured: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const c = (configured ?? '').trim();
  if (c !== '') return c;
  const g = (env['GH_ACCOUNT'] ?? '').trim();
  return g === '' ? null : g;
}

/** The logins in `gh auth status` text: "Logged in to <host> account <login>" (gh ≥ 2.40) or
 *  "Logged in to <host> as <login>" (older). Pure, for the tests. */
export function parseGhAuthStatusLogins(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/Logged in to \S+ (?:account|as) ([A-Za-z0-9-]+)/gu)) {
    if (!out.includes(m[1]!)) out.push(m[1]!);
  }
  return out;
}

/** The ACTIVE login in `gh auth status` text, per account block: gh ≥ 2.40 prints
 *  "Logged in to <host> account <login>" then "- Active account: true|false". One login with no marker
 *  (older gh) is the active one. `null` = it cannot be proven (several logins and no single `true`) —
 *  a caller must refuse, never guess. Pure, for the tests. */
export function parseGhActiveLogin(text: string): string | null {
  const parts = text.split(/(?=Logged in to \S+ (?:account|as) )/u);
  const blocks: Array<{ login: string; active: boolean | null }> = [];
  for (const part of parts) {
    const m = /^Logged in to \S+ (?:account|as) ([A-Za-z0-9-]+)/u.exec(part);
    if (m === null) continue;
    const marker = /Active account:\s*(true|false)/u.exec(part);
    blocks.push({ login: m[1]!, active: marker === null ? null : marker[1] === 'true' });
  }
  const distinct = [...new Set(blocks.map((b) => b.login))];
  if (distinct.length === 0) return null;
  const active = [...new Set(blocks.filter((b) => b.active === true).map((b) => b.login))];
  if (active.length === 1) return active[0]!;
  if (active.length === 0 && distinct.length === 1 && blocks.every((b) => b.active === null)) return distinct[0]!;
  return null;
}

/** A GitHub login as GitHub itself allows it — alphanumerics and single hyphens, ≤ 39 chars. The
 *  ONE validator for the deliver identity: the setting's 400 and the script's splice share it, so
 *  a value that passed the route can always be baked into a single-quoted shell literal. */
export function isGitHubLogin(login: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login);
}

/** The pull request a revision run pushes onto (DES-L9). `headRef` is a same-repository branch. */
export interface RevisedPullRequest {
  number: number;
  headRef: string;
  url: string;
}

/** A branch name the script may splice into a single-quoted literal and hand to git: the ref
 *  charset git accepts for `wicked/<run>`-style heads, no `..`, no leading `-`, no quotes. */
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export function isSafeRefName(name: string): boolean {
  return SAFE_REF.test(name) && !name.includes('..') && !name.endsWith('/') && !name.endsWith('.lock');
}

/** The one shape a PR URL may take before it is baked into the script and printed as the phase's
 *  last line (crew re-derives "delivered" from that line — `prUrlFrom`). */
const SAFE_PR_URL = /^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._-]+){2,}\/-\/merge_requests\/[0-9]+$|^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[0-9]+$|^https:\/\/dev\.azure\.com\/[A-Za-z0-9._~%()-]+\/[A-Za-z0-9._~%()-]+\/_git\/[A-Za-z0-9._~%()-]+\/pullrequest\/[0-9]+$/;

/** (crew#933) The seam the Azure DevOps resolver runs the deliver helper through (`node ado.mjs …`). */
export type AdoHelperExec = (args: string[], opts: { timeoutMs: number }) => Promise<{ stdout: string; stderr: string; code: number | null }>;

/** The helper written to a private temp dir and run with the node that runs crew; the credential
 *  stays in the daemon's environment and is read by the helper alone. */
export const defaultAdoHelperExec: AdoHelperExec = async (args, opts) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'crew-ado-'));
  try {
    const file = join(dir, 'ado.mjs');
    await writeFile(file, ADO_HELPER_JS, { mode: 0o600 });
    return await new Promise((resolve) => {
      execFile(process.execPath, [file, ...args], { timeout: opts.timeoutMs, encoding: 'utf8', env: withAdoCredential(childEnvWithBootEstateDb(process.env), process.env) }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null;
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** What `gh pr view` answers for a revision target (DES-L9 `resolvePullRequest`). */
export interface ResolvedPullRequest extends RevisedPullRequest {
  state: string;
}

export type PullRequestResolution =
  | { ok: true; pr: ResolvedPullRequest }
  | { ok: false; error: string };

/** The exec seam `resolvePullRequest` reads `gh` through — injectable so tests answer without gh. */
export type GhExec = (
  args: string[],
  /** `env`: variables set for this one gh call on top of the daemon's (the pinned token, {@link pinnedGhExec}). */
  opts: { cwd: string; timeoutMs: number; env?: Readonly<Record<string, string>> },
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

/** (crew#2011 C2) One glab call, with glab's own sign-in as the only credential: a forge token in the daemon's
 *  environment is dropped (`glabChildEnv`), as the deliver script unsets it. */
export const defaultGlabExec: GlabExec = (args, opts) =>
  new Promise((resolve) => {
    execFile('glab', args, { cwd: opts.cwd, timeout: opts.timeoutMs, encoding: 'utf8', env: glabChildEnv(childEnvWithBootEstateDb(process.env)) }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
    });
  });

export const defaultGhExec: GhExec = (args, opts) =>
  new Promise((resolve) => {
    // The daemon's governance-store variables never ride into a child (crew#495): the boot value is
    // restored and the exported store URL is stripped, the same helper every other spawn site uses.
    execFile('gh', args, { cwd: opts.cwd, timeout: opts.timeoutMs, encoding: 'utf8', env: { ...childEnvWithBootEstateDb(process.env), ...opts.env } }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
    });
  });

/**
 * (crew#1792) A gh exec whose reads run as the deliver identity, in the deliver script's own credential order
 * ({@link GITHUB_CREDENTIAL_LINES}, {@link GH_CALL_LINE}), so a PR the deliver identity can see is readable whatever
 * account gh has active on the host:
 *  - an exported `GH_TOKEN` wins, as in the script; with no identity configured, gh's own login reads;
 *  - on a github.com origin the call is pinned to it (`GH_HOST`/`GH_REPO`, so an inherited `GH_REPO` cannot point
 *    the read at another repository), and a configured identity (the repository's pin, the setting, else
 *    `GH_ACCOUNT`, {@link pushIdentityOf}) reads with that account's own token from gh's keyring
 *    (`gh auth token --user`), passed to this one call only;
 *  - an origin read as absent or not github.com: the identity does not apply, gh runs as it is;
 *  - with a pin to apply (an exported token or an identity), an origin that cannot be read, or gh holding no token for
 *    the account, is a failed read that says so, never a silent unpinned read.
 * `identity` is read per call (settings change at run time); so is the registered checkout's origin.
 */
export function pinnedGhExec(
  identity: () => Promise<string | null>,
  exec: GhExec = defaultGhExec,
  env: NodeJS.ProcessEnv = process.env,
): GhExec {
  return async (args, opts) => {
    const pin = await deliverPin(identity, exec, env, opts.cwd, opts.timeoutMs);
    if (pin.kind === 'refused') return { stdout: '', stderr: pin.why, code: 1 };
    if (pin.kind === 'unpinned') return exec(args, opts);
    const at = { GH_HOST: 'github.com', GH_REPO: `github.com/${pin.repo}` };
    return exec(args, { ...opts, env: { ...opts.env, ...at, ...(pin.token !== null ? { GH_TOKEN: pin.token } : {}) } });
  };
}

/**
 * The pin a read as the deliver identity takes in `cwd` ({@link pinnedGhExec}, {@link pinnedGitExec}): `unpinned` with
 * no exported `GH_TOKEN` and no identity, or on an origin that is not github.com; `refused` (said why) when a pin
 * applies and the origin or the identity's token cannot be read; else the origin's `owner/repo` and the identity's own
 * token (`null` = the exported `GH_TOKEN` stands).
 */
async function deliverPin(
  identity: () => Promise<string | null>,
  gh: GhExec,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
): Promise<{ kind: 'unpinned' } | { kind: 'refused'; why: string } | { kind: 'pinned'; repo: string; token: string | null }> {
  const exported = (env['GH_TOKEN'] ?? '').trim() !== '';
  const login = exported ? null : (await identity().catch(() => null)) || null;
  if (!exported && login === null) return { kind: 'unpinned' };
  if (login !== null && !isGitHubLogin(login)) return { kind: 'refused', why: `the deliver identity ${JSON.stringify(login.slice(0, 60))} is not a GitHub login` };
  const origin = await readDeliverOriginUrl(cwd).catch(() => null);
  if (origin === null) {
    return { kind: 'refused', why: `could not read the repository's origin, so the read cannot be pinned to it${login === null ? '' : ` as the deliver identity ${login}`}` };
  }
  const repo = githubRepoOf(origin);
  if (repo === null) return { kind: 'unpinned' };
  if (login === null) return { kind: 'pinned', repo, token: null };
  const read = await gh(['auth', 'token', '--hostname', 'github.com', '--user', login], { cwd, timeoutMs });
  const token = read.code === 0 ? read.stdout.trim() : '';
  if (token === '') {
    return { kind: 'refused', why: `gh holds no token for ${login} on this machine and no GH_TOKEN is exported, so it cannot read as the deliver identity` };
  }
  return { kind: 'pinned', repo, token };
}

/** The git seam crew's own reads go through: exit codes kept, never thrown; `env` is set for this one call. */
export type GitExec = (
  args: string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/**
 * (crew#1804) A git seam whose `fetch origin [<branch>]` runs as the deliver identity, the way the deliver script's
 * `_gnet` fetches: from the canonical https URL of the github.com origin, with a one-command credential helper carrying
 * the pinned token (from this call's environment, never argv), git's own helpers and any ambient `http.extraHeader`
 * off, redirects refused and `GIT_ALLOW_PROTOCOL=https`. The fetch writes `refs/remotes/origin/…` as `git fetch origin`
 * does. Pinned in {@link pinnedGhExec}'s order; every other git command, and a fetch with nothing to pin, runs as is.
 */
export function pinnedGitExec(
  identity: () => Promise<string | null>,
  git: GitExec,
  gh: GhExec = defaultGhExec,
  env: NodeJS.ProcessEnv = process.env,
): GitExec {
  return async (args, cwd, extra) => {
    const branch = args[2];
    if (args[0] !== 'fetch' || args[1] !== 'origin' || args.length > 3 || (branch !== undefined && !isSafeRefName(branch))) return git(args, cwd, extra);
    const pin = await deliverPin(identity, gh, env, cwd, 5_000);
    if (pin.kind === 'refused') return { stdout: '', stderr: pin.why, code: 1 };
    if (pin.kind === 'unpinned') return git(args, cwd, extra);
    const url = `https://github.com/${pin.repo}.git`;
    // A `url.*.insteadOf` that rewrites the canonical URL (to another login's https URL, say) would fetch as someone
    // else: refused, as the deliver script refuses it before `_gnet` (xreview r1).
    const rewrites = await git(['config', '--get-regexp', '^url\\..*\\.insteadof$'], cwd);
    if (rewrites.code !== 0 && rewrites.code !== 1) return { stdout: '', stderr: "could not read git's url rewrites, so the fetch cannot be pinned", code: 1 };
    for (const line of rewrites.code === 0 ? rewrites.stdout.split('\n') : []) {
      const value = line.slice(line.indexOf(' ') + 1).trim();
      if (line.includes(' ') && value !== '' && url.startsWith(value)) {
        return { stdout: '', stderr: `git config rewrites ${value} (a url.*.insteadOf), so the fetch would not use the deliver identity; remove the rewrite for this repository`, code: 1 };
      }
    }
    const refspec = branch === undefined ? '+refs/heads/*:refs/remotes/origin/*' : `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
    const token = pin.token ?? (env['GH_TOKEN'] ?? '').trim();
    return git(
      [
        '-c', 'credential.helper=', '-c', `credential.https://github.com.helper=${GITHUB_TOKEN_HELPER}`,
        // No hook, alternate-refs command, askpass, maintenance or submodule fetch runs with the token in its
        // environment (xreview r1, r2; the same keys apps/git.ts pins off).
        '-c', `core.hooksPath=${devNull}`, '-c', 'core.alternateRefsCommand=', '-c', 'core.askPass=', '-c', 'credential.interactive=false',
        '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
        'fetch', '-q', '--no-recurse-submodules', url, refspec,
      ],
      cwd,
      {
        ...extra,
        // An inherited GIT_CONFIG_PARAMETERS is read after GIT_CONFIG_COUNT and could restore another login's header.
        GIT_CONFIG_PARAMETERS: '',
        GIT_CONFIG_COUNT: '4',
        GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: '',
        GIT_CONFIG_KEY_1: `http.${url}.extraHeader`, GIT_CONFIG_VALUE_1: '',
        GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
        GIT_CONFIG_KEY_3: `http.${url}.followRedirects`, GIT_CONFIG_VALUE_3: 'false',
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_TERMINAL_PROMPT: '0',
        // An empty GIT_ASKPASS is no askpass at all (git's prompt.c), so no prompt program sees the token either.
        GIT_ASKPASS: '',
        GH_TOKEN: token,
      },
    );
  };
}

/** The deliver script's one-command credential helper: the token from the call's own `GH_TOKEN`. */
const GITHUB_TOKEN_HELPER = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';

/**
 * `git remote get-url --push origin` in `rootPath` — the deliver gate's origin preflight (F2).
 *
 * `--push` because the sentence is about the PUSH: `git push origin` uses `remote.origin.pushurl`
 * when one is configured, so a repo whose FETCH url is GitHub while its PUSH url is not (or the
 * reverse) would otherwise get a card describing a destination the branch never reaches (codex
 * review of this PR, HIGH). With no `pushurl` configured git answers the fetch url, so the common
 * case is unchanged.
 *
 *  - the trimmed URL when git answered one;
 *  - `''` when git said there is NO such remote — the one answer that licenses the card to claim
 *    "this repository has no origin";
 *  - `null` for everything else (git missing, a timeout, a root that is not a checkout). "Could
 *    not read it" is not a licence to claim anything about it either way, so the card keeps its
 *    generic sentence.
 *
 * A run worktree shares its repository's remotes and does not exist yet at compose time, so this
 * reads the REGISTERED repo root. Bounded to 5 s, once per delivering launch.
 */
export async function readDeliverOriginUrl(rootPath: string): Promise<string | null> {
  const res = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve) => {
    execFile(
      'git',
      ['remote', 'get-url', '--push', 'origin'],
      { cwd: rootPath, timeout: 5_000, encoding: 'utf8', env: gitChildEnv(process.env) },
      (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null;
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
      },
    );
  });
  if (res.code === 0) {
    const url = res.stdout.trim();
    // git can exit 0 with nothing for a remote configured with an empty URL — unknown, not absent.
    return url === '' ? null : url;
  }
  return /no such remote/i.test(res.stderr) ? '' : null;
}

/**
 * Resolve `revisesPr` (a PR number) to the head branch the run will base on and push to — the
 * daemon's job, since the engine has no GitHub client (DES-L9 §2). Bounded to 5 s; every failure
 * is a NAMED refusal (the route answers 409), never a silent second PR:
 *  - not OPEN (merged / closed) — only an open pull request can be revised;
 *  - a fork PR (`isCrossRepository`) — the run's clone cannot push to another repository's branch;
 *  - a head branch name the script cannot splice safely;
 *  - `gh` unavailable, unauthenticated, timed out or answering anything but the JSON asked for.
 */
export async function resolvePullRequest(
  repoRoot: string,
  number: number,
  exec: GhExec = defaultGhExec,
  adoExec: AdoHelperExec = defaultAdoHelperExec,
  /** (crew#2011) The operator-declared forge hosts (`forgeHosts` setting); (crew#2032) `null` = unknown. */
  forgeHosts: readonly ForgeHost[] | null = [],
  /** (crew#2011 C2) The glab a GitLab origin's merge request is read with. */
  glabExec: GlabExec = defaultGlabExec,
  /** (crew#2105) The Azure DevOps connection for the origin's organization: its credential is read first. */
  adoConnection: AdoConnection | null = null,
): Promise<PullRequestResolution> {
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: `revisesPr must be a positive pull request number (got ${number})` };
  // (crew#2011) The origin's deliver adapter answers (`view`), in gh's shape, so one parse serves every adapter: gh, or
  // (crew#933) Azure DevOps through its REST API with the daemon's own credential (the deliver helper's `view`). An
  // origin with no adapter is asked through gh, as before the seam.
  const originUrl = await readDeliverOriginUrl(repoRoot).catch(() => null);
  // (crew#2032) Hosts unknown and the origin on a host the built-in table does not name: which adapter answers cannot be
  // told, so nothing is asked.
  const unknownHost = unknownForgeHostOf(originUrl, forgeHosts);
  if (unknownHost !== null) return { ok: false, error: `revisesPr #${number}: ${unknownForgeHostsReason(unknownHost)}. Fix settings.json, then relaunch` };
  const found = deliverAdapterFor(originUrl, forgeHosts ?? []);
  const adapter = found?.adapter ?? DELIVER_ADAPTERS.github;
  const who = adapter.who;
  // (crew#2105) The connection's credential goes only to the organization it was chosen for: the origin read here is the
  // one the request is sent to, and the caller chose the connection from its own read.
  const connectionRef = adoConnection !== null && adoRepoOf(originUrl)?.org.toLowerCase() === adoConnection.org ? adoConnection.ref : null;
  let out: { stdout: string; stderr: string; code: number | null };
  try {
    out =
      found === null
        ? await exec(['pr', 'view', String(number), '--json', 'headRefName,state,isCrossRepository,url'], { cwd: repoRoot, timeoutMs: 5000 })
        : await adapter.view(found.half, originUrl ?? '', repoRoot, number, { gh: exec, ado: adoExec, glab: glabExec, adoRef: connectionRef });
  } catch (err) {
    return { ok: false, error: `${who} could not read PR #${number}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (out.code !== 0) {
    const why = (out.stderr || out.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300);
    return { ok: false, error: `${who} could not read PR #${number}: ${why || (out.code === null ? `${who} timed out or could not be spawned` : `exit ${out.code}`)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    return { ok: false, error: `${who} could not read PR #${number}: its answer was not the JSON asked for` };
  }
  const r = (parsed ?? {}) as Record<string, unknown>;
  const headRef = r['headRefName'];
  const state = r['state'];
  const url = r['url'];
  if (typeof headRef !== 'string' || typeof state !== 'string' || typeof url !== 'string') {
    return { ok: false, error: `${who} could not read PR #${number}: headRefName / state / url missing from its answer` };
  }
  if (state !== 'OPEN') return { ok: false, error: `revisesPr #${number} is ${state} — only an open pull request can be revised` };
  if (r['isCrossRepository'] === true) {
    return { ok: false, error: `revisesPr #${number} is a fork pull request (its head lives in another repository) — only a same-repository branch can be revised` };
  }
  if (!isSafeRefName(headRef)) return { ok: false, error: `revisesPr #${number}'s head branch name cannot be used as a push target: ${JSON.stringify(headRef)}` };
  if (!SAFE_PR_URL.test(url) || (url.includes('/-/merge_requests/') && adapter.id !== 'gitlab')) return { ok: false, error: `revisesPr #${number}: ${who} answered a URL that is not a pull request URL (${url.slice(0, 120)})` };
  return { ok: true, pr: { number, headRef, url, state } };
}

/**
 * The env var the engine hands the deliver command with the remote-tip commit it VERIFIED the
 * run's work against (wicked-core#431 / #433, `deliver_lift.rs` `VERIFIED_BASE_ENV`): set on a
 * lift outcome of `unchanged` or `lifted`, absent when the lift was skipped (no remote, no default
 * ref, a branch carrying its own commits) — and never set on a post-hoc `POST /runs/:id/deliver`,
 * which has no engine verification to pin to (`api/post-hoc-deliver.ts` strips it).
 */
export const DELIVER_VERIFIED_BASE_ENV = 'WICKED_DELIVER_VERIFIED_BASE';

/**
 * The sentinel the deliver script prints when `origin/<default>` no longer resolves to
 * {@link DELIVER_VERIFIED_BASE_ENV} after the script's own fetch: the remote advanced between the
 * engine's re-verify and the push window, so the rebase below would carry the base PAST what was
 * verified. The script refuses BEFORE staging anything. Deliberately NOT a
 * {@link DELIVER_LIFT_CONFLICT_MARKER}: a moved base is not a recoverable strand — a post-hoc lift
 * would push a tree nobody verified on the new base; the remedy is the engine's own retry (approve
 * the deliver gate: it lifts onto the new tip and re-runs the repository's checks first).
 */
export const DELIVER_BASE_MOVED_MARKER = 'deliver: BASE MOVED since verification';

/**
 * The env var the daemon sets on a POST-HOC lift (`POST /runs/:id/deliver`, `api/post-hoc-deliver.ts`)
 * and the engine never does. A post-hoc lift has no engine verification to protect, so the
 * crew#426 preflight may regenerate tracked files and deliver them (disclosed); an engine-driven
 * deliver Tool unit — the variable absent — refuses instead ({@link DELIVER_PREFLIGHT_CHANGED_MARKER}).
 */
export const DELIVER_POSTHOC_ENV = 'WICKED_DELIVER_POSTHOC';

/**
 * (wicked-core#850, codex audit EX-04) The line a POST-HOC lift prints once its tree is final, and
 * the label it appends to the PR body: no engine lift re-verified what it pushes, so the delivery
 * is UNVERIFIED, and both trees are named — the run's work as it stood (`tree-before`, after the
 * commit) and what is delivered (`tree-after`, after the rebase). The daemon records the run's
 * delivery as unverified from this line ({@link unverifiedTreesFrom}); an engine-driven deliver
 * unit (no {@link DELIVER_POSTHOC_ENV}) never prints it — the engine's lift re-verified that tree.
 */
export const DELIVER_UNVERIFIED_MARKER = 'deliver: UNVERIFIED post-hoc';

/** The trees a post-hoc lift's {@link DELIVER_UNVERIFIED_MARKER} line names; `null` when absent. */
export function unverifiedTreesFrom(output: string): { treeBefore: string | null; treeAfter: string | null } | null {
  let found: { treeBefore: string | null; treeAfter: string | null } | null = null;
  for (const line of output.split('\n')) {
    if (!line.startsWith(DELIVER_UNVERIFIED_MARKER)) continue;
    const before = /tree-before=([0-9a-f]{7,64})/.exec(line)?.[1] ?? null;
    const after = /tree-after=([0-9a-f]{7,64})/.exec(line)?.[1] ?? null;
    found = { treeBefore: before, treeAfter: after }; // the LAST such line wins
  }
  return found;
}

/**
 * The sentinel the deliver script prints when the crew#426 preflight (`npm install` + the
 * `manifest:endpoints` / `generate:api-tests` codegen) CHANGED the worktree AFTER the engine had
 * verified it (wicked-core#433 review addendum): the tree that would ship is then not the tree the
 * repository's checks certified, and the script refuses before staging anything, leaving the
 * regenerated files in the worktree. Not a {@link DELIVER_LIFT_CONFLICT_MARKER}: the remedy is to
 * approve the retry — the engine re-verifies the changed tree first, and the retry's preflight
 * regenerates nothing more.
 */
export const DELIVER_PREFLIGHT_CHANGED_MARKER = 'deliver: PREFLIGHT CHANGED the verified tree';

/**
 * The BASE heredoc delimiter the script writes its fallback text through. A QUOTED heredoc expands
 * nothing — `$`, backticks, quotes and backslashes in the intent are inert — so the only way the
 * caller-supplied text could break out is a line equal to the delimiter. That line is never
 * removed or altered (it may be the title itself — Copilot on #525): {@link heredocDelimiter}
 * picks a delimiter no line of the text equals, so the text rides verbatim and the heredoc still
 * ends exactly where the script says it ends.
 */
export const DELIVER_TEXT_HEREDOC = 'WICKED_CREW_DELIVER_TEXT_EOF';

/**
 * The framed PR/commit text as heredoc body lines. This is a containment boundary, not cosmetics:
 * the intent is caller-supplied free text off `POST /runs` and it is being spliced into a bash
 * script. CR and every control character other than tab and newline are removed (a bare CR could
 * split a line in the CLI's eyes); nothing else is touched.
 */
export function heredocLines(framed: string): string[] {
  return framed
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/\n$/, '')
    .split('\n');
}

/**
 * A heredoc delimiter none of `lines` equals: the base, or the base with a numeric suffix
 * (`…_EOF_1`, `…_EOF_2`, …) when the text happens to carry the base as a whole line. The framing
 * (line 1 = title) is therefore never disturbed by containment.
 */
export function heredocDelimiter(lines: readonly string[]): string {
  let delimiter = DELIVER_TEXT_HEREDOC;
  for (let n = 1; lines.includes(delimiter); n += 1) delimiter = `${DELIVER_TEXT_HEREDOC}_${n}`;
  return delimiter;
}

/**
 * The daemon origin as a single-quoted shell literal, or `''` when it is not a plain http(s)
 * origin. Same containment logic as the heredoc: nothing that is not `scheme://host[:port]` is
 * ever spliced into the script, so a hostile value can only cost the callback, never a line.
 */
function apiOriginLiteral(origin: string | null | undefined): string {
  if (origin === null || origin === undefined) return '';
  const trimmed = origin.replace(/\/+$/, '');
  return /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(trimmed) ? trimmed : '';
}

/** A POSIX single-quoted shell word for `s` (an embedded `'` becomes `'\\''`). */
export function shellSingleQuote(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

/** (crew#1527) The deliver script's GitHub CREDENTIAL RESOLUTION on a github.com origin (inside its
 *  `if [ -n "$GHREPO" ]`): an exported `GH_TOKEN` wins (`GHPIN=exported`); else a push identity reads that account's
 *  token from gh's keyring (`GHPIN=keyring`); else gh's own login, which `gh auth status` must accept. A missing
 *  credential calls `_credmissing github "<why>"`. ONE text: {@link deliverPrScript} runs it, and delivery readiness
 *  (setup/delivery-readiness.ts) runs the same lines, in the same shell and environment, before the first job. */
/** The script's gh call (`_gh`): with a resolved token (`GHT`), gh runs on that token against github.com, one command
 *  at a time; without one, on gh's own login. Shared with delivery readiness (crew#1527). */
export const GH_CALL_LINE =
  '_gh() { if [ -n "$GHT" ]; then GH_TOKEN="$GHT" GH_HOST=github.com GH_REPO="github.com/$GHREPO" gh "$@"; else gh "$@"; fi; }';

export const GITHUB_CREDENTIAL_LINES: readonly string[] = [
  '  if [ -n "${GH_TOKEN:-}" ]; then GHT="$GH_TOKEN"; GHPIN=exported',
  '  elif [ -n "${GH_ACCOUNT:-}" ]; then',
  `    command -v gh >/dev/null 2>&1 || _credmissing github "GitHub credentials not configured: gh is not installed and no GH_TOKEN is exported, so $GH_ACCOUNT's token cannot be read. Install gh and run gh auth login as $GH_ACCOUNT, or export GH_TOKEN in the daemon's environment."`,
  `    GHT=$(gh auth token --hostname github.com --user "$GH_ACCOUNT" 2>/dev/null || true); [ -n "$GHT" ] || _credmissing github "GitHub credentials not configured: gh holds no token for $GH_ACCOUNT on this machine and no GH_TOKEN is exported. Run gh auth login as $GH_ACCOUNT on this machine (gh 2.40 or newer), or export GH_TOKEN in the daemon's environment."`,
  '    GHPIN=keyring',
  '  else',
  // (crew#720) Unpinned: gh's own login is the credential, so gh absent or signed out is the
  // same credentials-missing refusal.
  `    if ! command -v gh >/dev/null 2>&1; then _credmissing github "GitHub credentials not configured: gh is not installed and no GH_TOKEN is exported. Install gh and run gh auth login, or export GH_TOKEN in the daemon's environment."; fi`,
  `    gh auth status --hostname github.com >/dev/null 2>&1 || _credmissing github "GitHub credentials not configured: gh is not signed in to github.com and no GH_TOKEN is exported. Run gh auth login on this machine, or export GH_TOKEN in the daemon's environment."`,
  '  fi',
];

/**
 * (crew#1862) The first lines of the deliver and redeliver scripts: what `gitChildEnv` gives the gits crew starts itself,
 * for the gits a script starts. The raw Azure DevOps variables lose their export (they stay readable here, for the
 * credential preflight) and only the header mint exports them again, in its own subshell; every git, and every hook,
 * filter or fsmonitor daemon of one, reads `core.fsmonitor=false` last. Every spelling of the names is unexported, in
 * any letter case: a Windows child reads `Azure_Devops_Ext_Pat` as the same variable (`withoutAdoCredential`).
 */
export const SCRIPT_GIT_ENV_LINES: readonly string[] = [
  `export -n ${ADO_RAW_ENV.join(' ')}`,
  `for _v in $(compgen -e); do case "$_v" in ${ADO_RAW_ENV.map((n) => n.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`)).join('|')}) export -n "$_v";; esac; done`,
  `export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+\$GIT_CONFIG_PARAMETERS }${FSMONITOR_OFF_PARAMETER}"`,
];

/** The `_rebasing` shell helper the shared resolver loop below calls. */
export const REBASING_LINE =
    '_rebasing() { [ -d "$(git rev-parse --git-path rebase-merge 2>/dev/null)" ] || [ -d "$(git rev-parse --git-path rebase-apply 2>/dev/null)" ]; }';

/**
 * (crew#2011 C2) The JSON the GitLab arm writes and reads, run by the node crew runs on (`node -e`): glab answers JSON and
 * the shell has no parser. One verb per use; it prints nothing and exits 1 when the answer is not what was asked for.
 *  - `mr <title file> <body file> <source> <target>` / `edit <title file> <body file>` / `note <body file>`: a request
 *    body for `glab api --input` (raw JSON, so nothing in the text is read as a glab placeholder or a typed field);
 *  - `open <host> <project> <source> <target>` (a list on stdin) and `one …` (one merge request): the web URL of an
 *    OPEN merge request for exactly that source and target branch in that project (never a fork's, never a closed one);
 *  - `state` (one merge request): OPEN, MERGED or CLOSED; `text` (one merge request): its title, a blank line and its
 *    description as GitLab holds them; `login` (the user): the username.
 * Every description and note it writes has GitLab's quick actions neutralised (a line starting `/close`, `/merge`, … is
 * kept as text), so nothing quoted from the intent or a seat's report can act on the merge request.
 */
export const GITLAB_JSON_JS = [
  'const fs=require("fs");const [op,...a]=process.argv.slice(1);',
  'const rd=()=>JSON.parse(fs.readFileSync(0,"utf8"));const txt=(f)=>fs.readFileSync(f,"utf8");const say=(x)=>{if(typeof x!=="string"||x==="")process.exit(1);process.stdout.write(x+"\\n");};',
  // GitLab runs a line that starts with `/word` in a description or note as a quick action (`/close`, `/merge`,
  // `/target_branch`): a zero-width space before the slash keeps it text, read the same.
  'const qa=(t)=>t.replace(/^([ \\t>]*)\\//gm,"$1\\u200b/");',
  'const ok=(m,h,p,s,t)=>m!==null&&typeof m==="object"&&m.state==="opened"&&m.source_branch===s&&m.target_branch===t&&typeof m.source_project_id==="number"&&m.source_project_id===m.target_project_id&&typeof m.web_url==="string"&&m.web_url.toLowerCase()===("https://"+h+"/"+p+"/-/merge_requests/"+m.iid).toLowerCase();',
  'try{',
  'if(op==="mr")say(JSON.stringify({source_branch:a[2],target_branch:a[3],title:txt(a[0]).replace(/\\n+$/,""),description:qa(txt(a[1])),remove_source_branch:false}));',
  'else if(op==="edit")say(JSON.stringify({title:txt(a[0]).replace(/\\n+$/,""),description:qa(txt(a[1]))}));',
  'else if(op==="note")say(JSON.stringify({body:qa(txt(a[0]))}));',
  'else if(op==="open"){const l=rd();const m=Array.isArray(l)?l.filter((x)=>ok(x,a[0],a[1],a[2],a[3])).sort((x,y)=>x.iid-y.iid)[0]:undefined;say(m&&m.web_url);}',
  'else if(op==="one"){const m=rd();say(ok(m,a[0],a[1],a[2],a[3])?m.web_url:"");}',
  'else if(op==="state"){const m=rd();say(m.state==="opened"?"OPEN":m.state==="merged"?"MERGED":typeof m.state==="string"?"CLOSED":"");}',
  'else if(op==="text"){const m=rd();say(typeof m.title==="string"?m.title+"\\n\\n"+(typeof m.description==="string"?m.description:""):"");}',
  'else if(op==="login"){say(rd().username);}',
  'else process.exit(2);',
  '}catch(e){process.exit(1);}',
].join('');

/**
 * (crew#2011 C2) The GitLab arm of a NEW merge request, after the push. The open merge request for exactly this source and
 * target branch is ADOPTED before one is created (a retry after "pushed, then the create timed out" finds it), and a
 * create that answers no merge request asks again before it fails, so the same attempt adopts one it made. A closed or
 * merged one is never adopted. Done is re-derived as on GitHub: a merge request URL in this project AND the remote
 * branch ahead of the base. An adopted merge request's description is rewritten from this attempt's run record.
 */
const GITLAB_MR_LINES: readonly string[] = [
  `  printf '%s\\n' "$TITLE" > "$TD/title"`,
  // One page of 100: GitLab allows one open merge request per source branch and project, and the run branch is the run's own.
  '  _glopen() { _glab -X GET "$GLAPI/merge_requests" -f source_branch="$B" -f target_branch="$DEF" -f state=opened -f per_page=100 2>/dev/null | _gljs open "$GLHOST" "$GLPROJ" "$B" "$DEF" 2>/dev/null; }',
  '  OUT=""; URL=$(_glopen || true)',
  '  if [ -n "$URL" ]; then EXISTING=1',
  '  else',
  '    _gljs mr "$TD/title" "$TD/body" "$B" "$DEF" > "$TD/mr.json" || { echo "deliver: could not write the merge request body for $B — the branch is pushed; approve to retry the deliver phase"; exit 1; }',
  // glab's stderr is kept apart from its JSON answer. A create that answers no merge request (a timeout after GitLab
  // made it) asks again: the one this attempt made is found, never a second created.
  '    if OUT=$(_glab -X POST "$GLAPI/merge_requests" --input "$TD/mr.json" 2>"$TD/glerr"); then URL=$(printf \'%s\' "$OUT" | _gljs one "$GLHOST" "$GLPROJ" "$B" "$DEF" 2>/dev/null || true); fi',
  '    if [ -z "$URL" ]; then cat "$TD/glerr" 2>/dev/null || true; URL=$(_glopen || true); [ -z "$URL" ] || echo "deliver: GitLab gave no answer to the create, but the merge request this attempt made is open: $URL"; fi',
  '  fi',
  '  [ -n "$URL" ] || { echo "deliver: the GitLab merge request for $B was not opened (above) — the branch is pushed; approve to retry the deliver phase (it re-pushes $B and opens or adopts the merge request)"; exit 1; }',
  '  P=$(git rev-list --count "$D..origin/$B")',
  '  [ "$P" -ge 1 ] || { echo "deliver: $B is not ahead of $D on the remote after the push — refusing to report a delivery with no commits"; exit 1; }',
  '  if [ -z "${EXISTING:-}" ]; then echo "deliver: merge request $URL opened for $B with $P commit(s) on top of $D"',
  '  else',
  '    echo "deliver: merge request $URL already exists for $B (an earlier attempt of this run opened it); the push updated it with $P commit(s) on top of $D — recorded as this run\'s delivery"',
  '    if [ -z "$FROMRUN" ]; then echo "deliver: the merge request text is the launch-time fallback, not the run record — the description of $URL is left as it is"',
  '    elif _gljs edit "$TD/title" "$TD/body" > "$TD/edit.json" && _glab -X PUT "$GLAPI/merge_requests/${URL##*/}" --input "$TD/edit.json" >/dev/null 2>"$TD/glerr"; then echo "deliver: description of $URL rewritten from the run record"',
  '    else cat "$TD/glerr" 2>/dev/null || true; echo "deliver: could not rewrite the description of $URL — it keeps its earlier text"; fi',
  '  fi',
  // The rules deferred to delivery are judged on the merge request's text AS GITLAB HOLDS IT, read back; unreadable,
  // nothing is handed back and the engine holds those rules for a person.
  '  if [ -n "${WICKED_DELIVER_TEXT_OUT:-}" ]; then',
  '    if _glab "$GLAPI/merge_requests/${URL##*/}" 2>/dev/null | _gljs text > "$TD/prtext" 2>/dev/null && [ -s "$TD/prtext" ]; then cp "$TD/prtext" "$WICKED_DELIVER_TEXT_OUT" 2>/dev/null || true; else echo "deliver: could not read back the text of $URL — the steering rules deferred to delivery are held for you"; fi',
  '  fi',
];

/**
 * (crew#2011 C2) The deliver script's preflight on a GitLab origin: glab's own sign-in for the origin's host is the one
 * credential. A forge token in the environment (GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN, CI_JOB_TOKEN), which glab
 * would read before its sign-in, is unset first, so no git hook, filter or npm script the phase runs can read it either.
 * The refusal names the host on its machine line (`CREDENTIALS-MISSING gitlab <host>`). `[]` for every other delivery.
 */
export function gitlabPreflightLines(glHost: string): string[] {
  if (glHost === '') return [];
  return [
    `unset ${GLAB_ENV_TOKENS.join(' ')}`,
    '[ -n "$GLPROJ" ] || { echo "deliver: origin on $GLHOST names no project there; nothing was staged, committed or pushed. The project is fixed when the delivery is composed, so a retry refuses the same way: reject, point origin at <group>/<project> on $GLHOST, and relaunch"; exit 1; }',
    '[ -x "$GLNODE" ] || { echo "deliver: no node binary to read GitLab\'s answers; nothing was staged, committed or pushed"; exit 1; }',
    `command -v glab >/dev/null 2>&1 || _credmissing "gitlab $GLHOST" "GitLab credentials not configured: glab is not installed, so no merge request can be opened on $GLHOST. Install glab and run glab auth login --hostname $GLHOST --web --setup-git-credential-helper on this machine."`,
    `glab auth status --hostname "$GLHOST" >/dev/null 2>&1 || _credmissing "gitlab $GLHOST" "GitLab credentials not configured: glab is not signed in to $GLHOST. Run glab auth login --hostname $GLHOST --web --setup-git-credential-helper on this machine."`,
    // The push goes to the consented project's canonical https URL with glab's sign-in (`_gnet`), never through origin's
    // configured URLs. A `url.*.insteadOf` that rewrites it would send it elsewhere: refused before staging (the GitHub rule).
    'GLGIT="https://$GLHOST/$GLPROJ.git"; NETGIT="$GLGIT"',
    'while IFS= read -r RW; do RWV=${RW#* }; [ -n "$RW" ] && [ -n "$RWV" ] || continue; case "$GLGIT" in "$RWV"*) echo "deliver: git config rewrites $RWV (a url.*.insteadOf), so the push would not go to $GLGIT with glab\'s sign-in; nothing was staged, committed or pushed. Remove the rewrite for this repository, then approve to retry the deliver phase"; exit 1;; esac; done <<GLRW_EOF',
    "$(git config --get-regexp '^url\\..*\\.(push)?insteadof$' 2>/dev/null || true)",
    'GLRW_EOF',
  ];
}

/**
 * The origin drift check for a delivery pinned to one repository on one host (a declared GitHub host, crew#2011; a
 * GitLab project, C2), before anything is fetched, staged or pushed: EVERY push URL of origin must be on exactly that
 * host (userinfo and port stripped, lowercased) and name exactly the consented path. The URLs are never printed.
 */
function pinnedOriginDriftLines(hostVar: string, pathVar: string, tag: string): string[] {
  return [
    `FL=$(printf '%s' "$${pathVar}" | tr 'A-Z' 'a-z'); FDRIFT=''; FANY=''`,
    'while IFS= read -r OU; do',
    '  [ -n "$OU" ] || continue; FANY=1',
    '  case "$OU" in',
    '    *://*) OH=${OU#*://}; OH=${OH%%/*}; OH=${OH##*@}; OH=${OH%%:*}; OP=${OU#*://*/};;',
    '    *) OH=${OU%%:*}; OH=${OH##*@}; OP=${OU#*:};;',
    '  esac',
    "  OH=$(printf '%s' \"$OH\" | tr 'A-Z' 'a-z'); OP=$(printf '%s' \"$OP\" | tr 'A-Z' 'a-z'); OP=${OP#/}; OP=${OP%/}; OP=${OP%.git}",
    `  [ "$OH" = "$${hostVar}" ] && [ "$OP" = "$FL" ] || FDRIFT=1`,
    `done <<${tag}`,
    '$(git remote get-url --push --all origin 2>/dev/null || true)',
    tag,
    `if [ -n "$FDRIFT" ] || [ -z "$FANY" ]; then echo "deliver: origin no longer points at $${pathVar} on $${hostVar} (or also pushes elsewhere), the repository this delivery was approved for — nothing was staged, committed or pushed. Point origin back at $${pathVar} on $${hostVar} alone, or reject and relaunch against the new remote"; exit 1; fi`,
  ];
}

/** (crew#2011 C2) {@link pinnedOriginDriftLines} for a GitLab project; `[]` for every other delivery. */
export function gitlabDriftLines(glHost: string): string[] {
  return glHost === '' ? [] : pinnedOriginDriftLines('GLHOST', 'GLPROJ', 'GLHOST_URLS');
}

/**
 * (crew#2011) The deliver script's preflight on a host the operator declared a GitHub host (`forgeHosts`): only gh's own
 * sign-in for that host is the credential. An exported `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` is unset first,
 * so no git hook, filter or npm script the phase runs can read it and no gh call (the checks helper's included, which
 * follows links a check reported) can send it to another host: gh's keyring login is scoped to the host it was made
 * for. The refusal names the host on its machine line (`CREDENTIALS-MISSING github <host>`), so the run record says
 * what to set for THAT host. Every gh call after it is pinned to the consented repository (`GH_REPO`, which gh reads as
 * it reads `--repo`), and every `gh api` call to that host (`GH_HOST`), whatever either the daemon inherited. `[]` for every
 * other delivery.
 */
export function declaredGithubPreflightLines(fHost: string): string[] {
  if (fHost === '') return [];
  return [
    'unset GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN',
    '[ -n "$FREPO" ] || { echo "deliver: origin on $FHOST (declared a GitHub host in forgeHosts) names no owner/repository there; nothing was staged, committed or pushed. The repository is fixed when the delivery is composed, so a retry refuses the same way: reject, point origin at <owner>/<repo> on $FHOST, and relaunch"; exit 1; }',
    `command -v gh >/dev/null 2>&1 || _credmissing "github $FHOST" "GitHub credentials not configured: gh is not installed, so no pull request can be opened on $FHOST (declared a GitHub host in forgeHosts). Install gh and run gh auth login --hostname $FHOST on this machine."`,
    `gh auth status --hostname "$FHOST" >/dev/null 2>&1 || _credmissing "github $FHOST" "GitHub credentials not configured: gh is not signed in to $FHOST (declared a GitHub host in forgeHosts). Run gh auth login --hostname $FHOST on this machine."`,
    'export GH_REPO="$FHOST/$FREPO" GH_HOST="$FHOST"',
  ];
}

/**
 * (crew#2011) The origin drift check for a declared GitHub host, before anything is fetched, staged or pushed: EVERY push
 * URL of origin must be on exactly that host (userinfo and port stripped, lowercased) and name exactly the consented
 * repository, as the github.com check (crew#736) reads github.com ones. The URLs are never printed.
 */
export function declaredGithubDriftLines(fHost: string): string[] {
  return fHost === '' ? [] : pinnedOriginDriftLines('FHOST', 'FREPO', 'FHOST_URLS');
}

/** The shared additive CHANGELOG-only rebase resolver loop (needs `_rebasing`, `$F`-style staged stages). */
export const CHANGELOG_REBASE_LINES: readonly string[] = [
    '  while _rebasing; do',
    '    CF=$(git diff --name-only --diff-filter=U || true)',
    '    [ -n "$CF" ] || break',
    // Any conflicted path that is not a CHANGELOG.md → a real collision; stop resolving and strand.
    '    if printf "%s\\n" "$CF" | grep -qvE "(^|/)CHANGELOG\\.md$"; then break; fi',
    // studio#1157 — main may have cut a release since the run branched. Compare BASE vs RUN
    // outside Unreleased, not main vs run: keep main's released sections and link refs intact.
    // Require all three stages, both destination/run headings, and strictly additive body hunks.
    // Place each new nonblank line at the end of its subsection in main (new subsections at the
    // end, unsectioned lines at the top), skipping verbatim duplicates anywhere in main's body.
    // Every scratch file uses TMPDIR; the per-file subshell cleans up on every refusal as well.
    '    if ! printf "%s\\n" "$CF" | while IFS= read -r F; do',
    '          [ -n "$F" ] || continue;',
    '          (',
    '            TB= TO= TT= BB= BT= DF= RF=',
    '            trap \'rm -f "$TB" "$TO" "$TT" "$BB" "$BT" "$DF" "$RF"\' 0',
    '            TB=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            TO=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            TT=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            BB=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            BT=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            DF=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            RF=$(mktemp "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || exit 1',
    '            git show ":1:$F" >"$TB" 2>/dev/null || exit 1',
    '            git show ":2:$F" >"$TO" 2>/dev/null || exit 1',
    '            git show ":3:$F" >"$TT" 2>/dev/null || exit 1',
    `            awk -v bb="$BB" -v bt="$BT" '${String.raw`
              FNR == 1 { body = 0 }
              /^## \[Unreleased\]/ { body = 1; found[FILENAME]++; next }
              body && /^## / { body = 0 }
              body {
                if (FILENAME == ARGV[1]) print > bb
                if (FILENAME == ARGV[3]) print > bt
                next
              }
              # Prefix lines so numeric-looking text (01 vs 1) compares verbatim.
              FILENAME == ARGV[1] { outside[++nb] = "x" $0 }
              FILENAME == ARGV[3] { if (("x" $0) != outside[++nt] || nt > nb) bad = 1 }
              END { if (!found[ARGV[2]] || !found[ARGV[3]] || nb != nt || bad) exit 1 }
            `}' "$TB" "$TO" "$TT" || exit 1`,
    '            DC=0; diff "$BB" "$BT" >"$DF" || DC=$?',
    '            [ "$DC" -le 1 ] || exit 1',
    `            awk '${String.raw`
              FILENAME == ARGV[1] {
                if ($0 ~ /^[0-9,]+[cd]/) bad = 1
                if ($0 ~ /^[0-9,]+a/) {
                  sub(/^[0-9,]+a/, ""); n = split($0, range, ",")
                  for (i = range[1]; i <= range[n]; i++) added[i] = 1
                }
                next
              }
              FILENAME == ARGV[2] {
                if (/^### /) section = $0
                if ((FNR in added) && /[^[:space:]]/) {
                  line[++nl] = $0; subsection[nl] = section
                }
                next
              }
              {
                ours[FNR] = $0; total = FNR
                if (/^## \[Unreleased\]/) { start = FNR; body = 1; section = ""; next }
                if (body && /^## /) { stop = FNR; body = 0 }
                if (body) {
                  seen[$0] = 1
                  if (/^### /) { section = $0; present[section] = 1 }
                  if (/[^[:space:]]/) last[section] = FNR
                }
              }
              END {
                if (bad) exit 1
                if (!stop) stop = total + 1
                for (i = 1; i <= nl; i++) {
                  if (line[i] in seen) continue
                  seen[line[i]] = 1; s = subsection[i]
                  if (!(s in wanted)) { order[++ns] = s; wanted[s] = 1 }
                  if (line[i] !~ /^### /) extra[s] = extra[s] line[i] "\n"
                }
                for (s in present) at[last[s]] = s
                for (i = 1; i <= total + 1; i++) {
                  if (i == stop) {
                    for (j = 1; j <= ns; j++) {
                      s = order[j]
                      if (s == "" || (s in present)) continue
                      if (appended || i == start + 1 || ours[i - 1] ~ /[^[:space:]]/) print ""
                      print s; printf "%s", extra[s]; appended = 1
                    }
                    if (appended && i <= total) print ""
                  }
                  if (i > total) break
                  print ours[i]
                  if (i == start && ("" in wanted)) { print ""; printf "%s", extra[""] }
                  if (i in at) printf "%s", extra[at[i]]
                }
              }
            `}' "$DF" "$BT" "$TO" >"$RF" || exit 1`,
    '            cat "$RF" >"$F" && git add -- "$F" || exit 1',
    '          ) || exit 1',
    '        done; then break; fi',
    '    GIT_EDITOR=true git -c core.editor=true rebase --continue >/dev/null 2>&1 || break;',
    '  done',
];

/**
 * The hardened deliver script, run as `bash -lc <script>` (login shell so the operator's PATH —
 * where `gh` lives — is loaded, same as the field overlay).
 *
 * `set -euo pipefail` is load-bearing and verified in force for this executor (crew#317): the
 * engine spawns `bash -lc` with this text verbatim, and `run_tool_cmd` turns a non-zero exit into
 * `StepStatus::Failed`. It is no longer the ONLY thing standing between a failed `gh` and a green
 * phase, though — the gh result is captured explicitly and success is re-derived from evidence.
 *
 * `intent` (the run's problem statement) is what the PR title and the commit subject are composed
 * from (`core/deliver-text.ts`); `opts` carries the rest of the launch-time facts and the daemon
 * origin the script asks for the run-derived text (crew#524).
 */
/**
 * (crew#720) The Azure DevOps repository a delivery composed with `opts` pushes to: `opts.adoTarget` when given, else the
 * one `opts.originUrl` names; `null` ⇒ not an Azure DevOps delivery. (crew#1843) The post-hoc deliver shell decides from
 * this same answer whether the script gets the raw credential, so the env and the script never disagree.
 */
export function deliverAdoTarget(opts: DeliverScriptOptions = {}): AdoRepo | null {
  return opts.adoTarget !== undefined ? opts.adoTarget : adoRepoOf(opts.originUrl);
}

export function deliverPrScript(intent?: string, opts: DeliverScriptOptions = {}): string {
  const commitEnv = opts.commitIdents == null ? '' :
    `GIT_AUTHOR_NAME=${shellSingleQuote(opts.commitIdents.author.name)} GIT_AUTHOR_EMAIL=${shellSingleQuote(opts.commitIdents.author.email)} GIT_COMMITTER_NAME=${shellSingleQuote(opts.commitIdents.committer.name)} GIT_COMMITTER_EMAIL=${shellSingleQuote(opts.commitIdents.committer.email)} `;
  const runId = opts.runId ?? opts.facts?.runId ?? '';
  const facts =
    opts.facts ??
    factsFromWorkflow({
      runId,
      intent,
      workflowId: null,
      repoRef: null,
      phases: [],
      runUrl: null,
      revisesPr: opts.revisesPr == null ? null : { number: opts.revisesPr.number, url: opts.revisesPr.url },
    });
  // The EMBEDDED fallback is bounded (`EMBEDDED_INTENT_CAP`): this script is one argv entry, and an
  // unbounded intent could exceed the platform's single-argument limit and E2BIG the phase before
  // it runs (Copilot on #525). The daemon-fetched text is never bounded this way. The issue
  // references (`Fixes #N` / `Refs:`) are derived from the FULL intent before the cut, so a closing
  // reference written past the cap still reaches the PR body (wave-3 isolation review).
  const fallback = composeEmbeddedDeliverText(facts);
  const api = apiOriginLiteral(opts.apiOrigin);
  // (crew#1885) The read key for `POST /deliver/text`: a file only the daemon's user can read, named here by path. The
  // key itself is never in this text, which is the shell's argv while the script runs (`bash -lc`).
  const keyFile = api === '' ? '' : (opts.keyFile ?? mintDeliverKey());
  // A quote is shell-quoted below; a line break would split the line the route reads the key's id from.
  if (/[\r\n]/.test(keyFile)) throw new Error('deliver read key: the key file path holds a line break');
  const fallbackLines = heredocLines(framedDeliverText(fallback));
  const heredoc = heredocDelimiter(fallbackLines);
  // crew#550: the PR title may run to GitHub's 256 characters, the commit subject stays at git's 72.
  // The subject is composed here from the same title; the script puts it above the full text when
  // the two differ, so the commit body opens with the whole title.
  const subjectLines = heredocLines(commitSubject(fallback.title));
  const fallbackTitleLines = heredocLines(fallback.title);
  // Never the text heredoc's own delimiter, so each heredoc has exactly one closing line.
  const subjectHeredoc = heredocDelimiter([...fallbackLines, ...subjectLines, ...fallbackTitleLines, heredoc]);
  // The run id for the daemon URL: the LAUNCH id when the composer knows it, pre-encoded as one
  // strict path segment (only `[A-Za-z0-9._~%-]` survive, so the single-quoted literal is safe);
  // otherwise derived from the branch at run time and percent-encoded byte-wise by the script.
  const runIdSegment = runId === '' ? '' : urlPathSegment(runId);
  // Revision inputs (DES-L9): fail CLOSED at compose time on anything the script could not splice
  // safely — a revision that silently fell back to a new PR is the duplicate the field is for.
  const revises = opts.revisesPr ?? null;
  if (revises !== null) {
    if (!Number.isInteger(revises.number) || revises.number <= 0) throw new Error(`revisesPr: not a pull request number: ${String(revises.number)}`);
    if (!isSafeRefName(revises.headRef)) throw new Error(`revisesPr #${revises.number}: head branch name cannot be a push target: ${JSON.stringify(revises.headRef)}`);
    if (!SAFE_PR_URL.test(revises.url)) throw new Error(`revisesPr #${revises.number}: not a pull request URL: ${JSON.stringify(revises.url)}`);
  }
  // (crew#549) The configured deliver identity, baked as a single-quoted literal. Fail CLOSED at
  // compose time on anything that is not a GitHub login: a run that silently delivered under an
  // unchecked identity is the defect, and a value that reached a shell literal unvalidated would
  // be worse than either.
  const identity = (opts.deliverIdentity ?? '').trim();
  if (identity !== '' && !isGitHubLogin(identity)) {
    throw new Error(`deliver identity: not a GitHub login: ${JSON.stringify(identity)}`);
  }
  // R1: the repository the consent card names IS the one `gh pr create` opens on. Without `--repo`
  // gh resolves the base itself (a `gh repo set-default`, an `upstream` remote), so "opens a pull
  // request there" could name one repository while the PR opened on another (codex review, HIGH).
  // `githubRepoOf` admits only `[A-Za-z0-9._-]+/[A-Za-z0-9._-]+`, safe in a single-quoted literal;
  // a non-github.com origin bakes '' and gh keeps resolving it (the push-only path keys on that).
  const ghRepo = githubRepoOf(opts.originUrl) ?? '';
  // (crew#2011) An origin on a host the operator declared a GitHub host (`forgeHosts`, a GitHub Enterprise Server):
  // gh's sign-in for THAT host is preflighted, the pull request opens on the repository the origin names there
  // (`--repo <host>/<owner>/<repo>`), the origin's host is re-checked before staging, and gh's "not a known GitHub
  // host" is a failure, never push-only. The github.com identity pin does not apply there (GHREPO stays '').
  const half = codeHalfOf(opts.originUrl, opts.forgeHosts ?? []);
  const fHost = half !== null && half.declared && half.adapter === 'github' ? half.host : '';
  // (crew#2032) The declared hosts are unknown (`null`) and the origin is on a host the built-in table does not name:
  // the script refuses before anything else runs. Absent means none declared, never unknown.
  const unknownHost = unknownForgeHostOf(opts.originUrl, opts.forgeHosts === undefined ? [] : opts.forgeHosts);
  if (fHost !== '' && !/^[a-z0-9.-]+$/.test(fHost)) throw new Error(`forgeHosts: not a host name: ${JSON.stringify(fHost)}`);
  const fRepo = fHost === '' ? '' : (githubRepoOn(opts.originUrl, fHost) ?? '');
  // (crew#2011 C2) A GitLab origin (gitlab.com, or a self-managed host declared in forgeHosts): the merge request opens
  // through `glab api` on the project the origin names, with glab's own sign-in for that host.
  const glHost = half !== null && half.adapter === 'gitlab' ? half.host : '';
  if (glHost !== '' && !/^[a-z0-9.-]+$/.test(glHost)) throw new Error(`gitlab: not a host name: ${JSON.stringify(glHost)}`);
  const glProj = glHost === '' ? '' : (gitlabProjectOn(opts.originUrl, glHost) ?? '');
  const glFetchArm =
    glHost === ''
      ? ''
      : ` elif [ -n "$GLGIT" ]; then _gnet fetch -q "$GLGIT" '+refs/heads/*:refs/remotes/origin/*' || { VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: GitLab refused the fetch of https://$GLHOST/$GLPROJ with glab's sign-in (above) — check that the sign-in can read the project, or a proxy or CA set only in this repository's git config (move it to the environment or the global git config); nothing was staged, committed or pushed; approve to retry the deliver phase; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; };`;
  // The revised merge request must be THIS project's, on THIS host; a merge request URL never revises anything else.
  if (revises !== null && (glHost !== '' || /\/-\/merge_requests\//.test(revises.url))) {
    if (glHost === '' || revises.url.toLowerCase() !== `https://${glHost}/${glProj}/-/merge_requests/${revises.number}`.toLowerCase()) {
      throw new Error(`revisesPr #${revises.number}: ${revises.url} is not merge request !${revises.number} of the project this delivery pushes to`);
    }
  }
  const prNum = revises === null ? '' : String(revises.number);
  const target = revises === null ? '' : revises.headRef;
  const prUrl = revises === null ? '' : revises.url;
  const nonce = opts.nonce ?? mintDeliverNonce();
  if (!/^[0-9a-fA-F]{16,64}$/.test(nonce)) throw new Error(`deliver nonce: not 16-64 hex digits: ${JSON.stringify(nonce)}`);
  // (crew#720) AN AZURE DEVOPS ORIGIN: the push and the pull request go through the REST API with
  // the daemon's own credential. (crew#933) A revision pushes onto the PR's head branch and comments
  // the run record as a thread, as on GitHub; the intent's Azure Boards work items (`AB#<id>`) are
  // linked on the PR it opens. Digits only, so the literal is safe.
  const ado = deliverAdoTarget(opts);
  const adoWorkItems = ado === null ? '' : adoWorkItemIds(intent ?? '').join(',');
  // (crew#2105) The connection's credential reference: a keychain account, nothing a shell reads. Only the connection for
  // the organization this script pushes to (the `same` check below holds origin to it) is ever used.
  const adoConn = opts.adoConnection ?? null;
  const adoRef = ado === null || adoConn === null || adoConn.org !== ado.org.toLowerCase() ? '' : adoConn.ref;
  if (adoRef !== '' && !ADO_CONNECTION_REF.test(adoRef)) throw new Error(`adoConnection: ${JSON.stringify(adoRef)} is not a credential reference the deliver helper reads`);
  // The revised PR must be THIS delivery's pull request: on Azure DevOps its URL names the target
  // repository and the number (an origin re-pointed between resolution and composition must not
  // push and comment on another organisation's PR); on GitHub it is never an Azure DevOps URL.
  if (revises !== null) {
    const isAdoUrl = revises.url.startsWith('https://dev.azure.com/');
    if (ado !== null ? revises.url.toLowerCase() !== `${ado.webUrl}/pullrequest/${revises.number}`.toLowerCase() : isAdoUrl) {
      throw new Error(`revisesPr #${revises.number}: ${revises.url} is not pull request #${revises.number} of the repository this delivery pushes to`);
    }
  }
  return [
    'set -euo pipefail',
    // (crew#1885, codex r2) A login profile (`bash -lc`) may have turned tracing on; the trace would print the read key
    // into the captured output. Off before anything else runs; the group's own stderr keeps the `set +x` line quiet.
    '{ set +x; } 2>/dev/null',
    // The engine concatenates the child's stdout and THEN its stderr, so anything git writes to
    // stderr would land after the PR URL and break "(f) the URL is the last line". Folding stderr
    // into stdout for the whole phase keeps the output in true chronological order and makes the
    // final `echo "$URL"` genuinely last.
    'exec 2>&1',
    // (crew#739) THE TRUSTED TERMINAL SENTINEL. Every exit — an explicit `exit`, a `set -e` failure,
    // the success paths — runs this trap, which prints exactly one `deliver: OUTCOME <nonce>
    // <verdict>` line LAST. VERDICT defaults to `failed`; only the script's own verdict sites set
    // `pr` | `pushed` | `rejected` | `stranded`. The trap also owns the temp-dir cleanup (a second
    // `trap … EXIT` would replace this one). The exit status is the script's, not the trap's.
    `${DELIVER_NONCE_VAR}='${nonce}'`,
    'VERDICT=failed',
    'TD=""',
    // `rc` keeps the script's exit status, and a failed cleanup can neither skip the sentinel nor
    // replace that status under `set -e` (codex review).
    `_outcome() { local rc=$?; [ -z "$TD" ] || rm -rf "$TD" || true; echo "${DELIVER_OUTCOME_MARKER} $${DELIVER_NONCE_VAR} $VERDICT"; exit "$rc"; }`,
    'trap _outcome EXIT',
    ...SCRIPT_GIT_ENV_LINES,
    // (crew#2032) Only a delivery composed with unknown hosts to a host that is not built in carries this line.
    ...(unknownHost === null
      ? []
      : [`echo ${shellSingleQuote(`deliver: ${unknownForgeHostsReason(unknownHost)}; nothing was staged, committed or pushed. The hosts are fixed when the delivery is composed, so a retry refuses the same way: fix settings.json, then reject and relaunch`)}; exit 1`]),
    // IDENTITY (DES-L9 D-18, crew#549 / F-RC1-010) — read ONCE, up front, before anything is
    // fetched, staged or pushed, so the refusal is the phase's WHOLE output (the engine's head-150
    // carries it). With GH_ACCOUNT set, a differing or unreadable active login REFUSES: the
    // daemon's push identity is what its gh (or an exported GH_TOKEN — then `gh api user` IS the
    // token's login) holds, disclosed on the gate card, never switched at push time. Unset ⇒
    // today's behaviour, now said aloud. No account name is baked into crew code (env-driven).
    // (crew#549) The CONFIGURED identity is the system setting `deliverIdentityLogin` — baked
    // here at compose time, validated against the GitHub login charset before it is spliced —
    // and the `GH_ACCOUNT` env var when the setting is empty (still supported; the setting wins
    // so a daemon started without the export is not silently unpinned). `GH_ACCOUNT` is then the
    // ONE name the refusals use, whichever source set it.
    // (crew#720) ONE CREDENTIAL PREFLIGHT SHAPE FOR EVERY PROVIDER. A missing provider credential
    // is refused HERE, before anything is fetched, staged, committed or pushed: the line names the
    // provider and what to set, the untracked recovery sentinel keeps the worktree, and the trusted
    // verdict is `rejected` with the push-refused marker, so the engine parks the run at its
    // deliver-refusal gate with the work kept — exactly like a push the remote refused.
    // The SHORT machine line comes last: the engine keeps only the head and the tail of a refused
    // unit's output as its denial, and crew reads the provider from that line.
    `_credmissing() { VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: $2 Nothing was staged, committed or pushed and the work stays in the worktree; set the credential, then approve to retry the deliver phase."; echo "${DELIVER_CREDENTIALS_MISSING_MARKER} $1; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; }`,
    `ADOGIT=${shellSingleQuote(ado?.gitUrl ?? '')}`,
    `ADOAPI=${shellSingleQuote(ado?.apiBase ?? '')}`,
    `ADOWEB=${shellSingleQuote(ado?.webUrl ?? '')}`,
    `ADOLOGIN=${shellSingleQuote(ado?.loginBase ?? '')}`,
    // The one transport the header may travel on — the canonical URL's own scheme (https; a test's
    // loopback server is http). `GIT_ALLOW_PROTOCOL` OVERRIDES any `protocol.<name>.allow` in the
    // repository's config, so a `url.*.insteadOf` rewrite to `ext::`, a remote helper, `file` or ssh
    // can never hand the header to another program (codex r1 + r2).
    `ADOPROTO=${shellSingleQuote(ado === null ? '' : new URL(ado.gitUrl).protocol.replace(':', ''))}`,
    "ADOHDR=''",
    `ADOREF=${shellSingleQuote(adoRef)}`,
    `ADOWI='${adoWorkItems}'`,
    // (crew#2011) Only a delivery to a declared host carries these lines; every other script is byte-for-byte as before.
    ...(fHost === '' ? [] : [`FHOST='${fHost}'`, `FREPO='${fRepo}'`]),
    // (crew#2011 C2) Only a GitLab delivery carries these lines. The node that runs crew reads glab's JSON.
    ...(glHost === ''
      ? []
      : [
          `GLHOST='${glHost}'`,
          `GLPROJ='${glProj}'`,
          "GLGIT=''",
          `GLAPI='projects/${encodeURIComponent(glProj)}'`,
          `GLNODE=$(command -v node || true); [ -n "$GLNODE" ] || GLNODE=${shellSingleQuote(process.execPath)}`,
          `GLJS=${shellSingleQuote(GITLAB_JSON_JS)}`,
          '_glab() { glab api --hostname "$GLHOST" "$@"; }',
          '_gljs() { "$GLNODE" -e "$GLJS" "$@"; }',
        ]),
    // (crew#940) THE PINNED GITHUB TOKEN lives in an UNEXPORTED shell variable and reaches each gh
    // and git network call one command at a time (`GH_TOKEN=… gh`, a one-command credential
    // helper for git) — never argv, disk or the log, and no child that does not talk to GitHub
    // inherits it. GHGIT is the canonical https URL a pinned github.com delivery fetches from and
    // pushes to; NETGIT is that URL or the Azure DevOps one, '' for a plain `origin` delivery.
    // An ambient `http.extraHeader` (actions/checkout writes one per host) would authenticate
    // before any helper is asked, and a `url.*.insteadOf` could rewrite the canonical URL to ssh
    // (whose key is another identity), so the GitHub arm of `_gnet` resets the header, allows only
    // https and refuses redirects, as the ADO arm does.
    "GHT=''",
    "GHPIN=''",
    "GHGIT=''",
    "NETGIT=''",
    // Pinned, gh talks to github.com whatever GH_HOST / GH_REPO the daemon inherited (codex r2).
    GH_CALL_LINE,
    // Plain `git` for a plain `origin` delivery. A delivery with a credential (the Azure DevOps header, the pinned
    // GitHub token, glab's sign-in for GitLab) runs every network call through `_netgit` (adjudication on #2109 R-B
    // round 2, generalised by crew#2115): GIT_DIR is a bare repository under $TD that the script owns (the worktree's
    // objects through alternates, its remote-tracking refs copied in so a fetch sends only the delta), and
    // GIT_CONFIG_PARAMETERS is reset to the fsmonitor pin. git then reads no local or per-worktree config of the run,
    // whatever its precedence: no hooks, askPass, proxy, CA, insteadOf or redirect setting there reaches the credential.
    // The operator's global and system config still apply. Hooks, askpass, interactive credentials, alternate refs,
    // submodule fetches and auto-maintenance are off; tracing, askpass and repository-location variables are dropped.
    // The credential lives only in that git's environment: the Azure DevOps header in an UNEXPORTED shell variable
    // (no file, no argv, no log), the GitHub token as that git's GH_TOKEN for its one-command helper, GitLab's from
    // glab on the helper's stdout. A push names the commit the worktree resolved; a fetch lands in the bare
    // repository, then the worktree fetches it from there with no credential.
    // Only the arms this script can take are composed: Azure DevOps under an Azure DevOps origin, GitLab under a
    // GitLab one, GitHub (GHGIT is set by a pinned token) always.
    `_gnet() { if ${ado === null ? '' : '[ -n "$ADOHDR" ] || '}[ -n "$GHGIT" ]${glHost === '' ? '' : ' || [ -n "$GLGIT" ]'}; then _netgit "$@"; else git "$@"; fi; }`,
    `_netgit() { local N CD op="$1" spec sha; shift; [ -n "$TD" ] || TD=$(mktemp -d "\${TMPDIR:-/tmp}/wicked-deliver.XXXXXX") || return 1; N="$TD/net.git"; if [ ! -d "$N" ]; then CD=$(git rev-parse --path-format=absolute --git-common-dir) && git init -q --bare --object-format="$(git rev-parse --show-object-format)" "$N" >/dev/null && printf '%s\\n' "$CD/objects" > "$N/objects/info/alternates" && { [ ! -f "$CD/shallow" ] || cp "$CD/shallow" "$N/shallow"; } && git for-each-ref --format='update %(refname) %(objectname)' refs/remotes/origin | GIT_DIR="$N" git update-ref --stdin || { echo "deliver: could not set up the transfer repository"; return 1; }; fi; case "$op" in push) spec="$2"; sha=$(git rev-parse --verify -q "\${spec%%:*}^{commit}") || return 1; _netrun "$N" push "$1" "$sha:\${spec#*:}";; fetch) spec="\${!#}"; _netrun "$N" fetch "$@" && git fetch -q "$N" "+\${spec#*:}:\${spec#*:}";; *) _netrun "$N" "$op" "$@";; esac; }`,
    `_netrun() ( N="$1"; shift; for _v in $(compgen -e); do case "$_v" in GIT_TRACE*|GIT_CURL_VERBOSE|GIT_SSL_NO_VERIFY|GIT_ASKPASS|SSH_ASKPASS|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE) unset "$_v";; esac; done; H=''; C=''; ${ado === null ? '' : 'if [ -n "$ADOHDR" ]; then U="$ADOGIT"; A="$ADOPROTO"; H="Authorization: $ADOHDR"; el'}if [ -n "$GHGIT" ]; then U="$GHGIT"; A=https; C=${shellSingleQuote(`credential.https://github.com.helper=${GITHUB_TOKEN_HELPER}`)}; export GH_TOKEN="$GHT"; ${glHost === '' ? '' : 'else U="$GLGIT"; A=https; C="credential.https://$GLHOST.helper=!glab auth git-credential"; '}fi; GIT_DIR="$N" GIT_CONFIG_PARAMETERS="${FSMONITOR_OFF_PARAMETER}" GIT_TRACE_REDACT=1 GIT_CONFIG_COUNT=11 GIT_CONFIG_KEY_0=http.extraHeader GIT_CONFIG_VALUE_0= GIT_CONFIG_KEY_1="http.$U.extraHeader" GIT_CONFIG_VALUE_1= GIT_CONFIG_KEY_2="http.$U.extraHeader" GIT_CONFIG_VALUE_2="$H" GIT_CONFIG_KEY_3=http.followRedirects GIT_CONFIG_VALUE_3=false GIT_CONFIG_KEY_4="http.$U.followRedirects" GIT_CONFIG_VALUE_4=false GIT_CONFIG_KEY_5=core.askPass GIT_CONFIG_VALUE_5= GIT_CONFIG_KEY_6=credential.interactive GIT_CONFIG_VALUE_6=false GIT_CONFIG_KEY_7=core.alternateRefsCommand GIT_CONFIG_VALUE_7=true GIT_CONFIG_KEY_8=fetch.recurseSubmodules GIT_CONFIG_VALUE_8=false GIT_CONFIG_KEY_9=maintenance.auto GIT_CONFIG_VALUE_9=false GIT_CONFIG_KEY_10=core.hooksPath GIT_CONFIG_VALUE_10=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL="$A" git -c credential.helper= \${C:+-c "$C"} "$@" )`,
    'if [ -n "$ADOGIT" ]; then',
    '  echo "deliver: Azure DevOps origin — $ADOWEB (the push and the pull request use the Azure DevOps connection\'s credential, else the daemon\'s; gh is not used)"',
    // (crew#2105) With a connection, the helper reads its credential (then the environment's) when it mints the header,
    // and says "not configured" (exit 4) when neither is there; without one, the environment alone is checked here.
    `  if [ -z "$ADOREF" ] && ! { [ -n "\${${ADO_PAT_ENV}:-}" ] || { ${ADO_SP_ENV.map((n) => `[ -n "\${${n}:-}" ]`).join(' && ')}; }; }; then _credmissing azure_devops ${shellSingleQuote(ADO_CREDENTIALS_MISSING_WHY)}; fi`,
    // The node that runs crew writes and runs the helper (plain JS, so a run that waited at its
    // gate across a crew upgrade still finds it).
    `  ADONODE=$(command -v node || true); [ -n "$ADONODE" ] || ADONODE=${shellSingleQuote(process.execPath)}`,
    '  [ -x "$ADONODE" ] || { echo "deliver: no node binary to run the Azure DevOps step; nothing was staged, committed or pushed"; exit 1; }',
    // Under TMPDIR explicitly: macOS `mktemp` without a template ignores TMPDIR, so inside a
    // sandbox that allows only its private TMPDIR (the repo-checks floor) the script failed here.
    '  TD=$(mktemp -d "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX")',
    // The helper text rides only in a script composed for an Azure DevOps origin (the script is one
    // argv entry; a GitHub delivery does not pay its bytes).
    ...(ado === null ? [] : [`  cat > "$TD/ado.mjs" <<'WICKED_CREW_ADO_HELPER_EOF'`, ...ADO_HELPER_JS.split('\n'), 'WICKED_CREW_ADO_HELPER_EOF']),
    // DRIFT: every push URL of origin must still name the consented repository (the GitHub rule,
    // crew#736). The URLs are passed as data, never printed (one may carry a token).
    '  "$ADONODE" "$TD/ado.mjs" same "$ADOGIT" "$(git remote get-url --push --all origin 2>/dev/null | sed -E "s#^(https?://)[^@/]*@#\\1#" || true)" || { echo "deliver: origin no longer points at $ADOWEB alone, the repository this delivery was approved for — nothing was staged, committed or pushed. Point origin back at it, or reject and relaunch against the new remote"; exit 1; }',
    `  ADORC=0; ADOHDR=$(export ${ADO_RAW_ENV.join(' ')}; "$ADONODE" "$TD/ado.mjs" header "$ADOLOGIN" "$ADOREF") || ADORC=$?`,
    `  if [ "$ADORC" = 4 ]; then _credmissing azure_devops ${shellSingleQuote(ADO_CREDENTIALS_MISSING_WHY)}; fi`,
    `  if [ "$ADORC" != 0 ]; then VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: could not obtain the Azure DevOps credential (above) — nothing was staged, committed or pushed; fix the credential, then approve to retry the deliver phase; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; fi`,
    // The raw credential leaves the environment now: nothing this script runs later (the crew#426
    // npm preflight, git's commit machinery) can read it.
    `  unset ${[ADO_PAT_ENV, ...ADO_SP_ENV].join(' ')}`,
    '  NETGIT="$ADOGIT"',
    'else',
    `CFG='${identity}'`,
    'if [ -n "$CFG" ]; then GH_ACCOUNT="$CFG"; fi',
    `GHREPO='${ghRepo}'`,
    // (crew#940, operator ruling 2026-10-10) THE PUSH IDENTITY IS CHOSEN PER COMMAND. On a github.com
    // origin an exported GH_TOKEN still wins; else, with an identity configured (the setting, the
    // repository's pin, or GH_ACCOUNT), the script reads THAT account's token from gh's keyring
    // itself (`gh auth token --user`) and hands it to its own gh calls and to its git fetch/push —
    // so gh's machine-wide ACTIVE account (which other tools switch) never decides who pushes.
    // An identity gh holds no token for is the shared "credentials not configured" refusal
    // (crew#720's shape): before anything is staged, recoverable, said on the gate card too. Off
    // github.com (GitHub Enterprise, GitLab, a local path) the github.com identity does not apply.
    'if [ -n "$GHREPO" ]; then',
    ...GITHUB_CREDENTIAL_LINES,
    '  if [ -n "$GHT" ]; then GHGIT="https://github.com/$GHREPO.git"; NETGIT="$GHGIT"; fi',
    // A `url.<base>.insteadOf` / `pushInsteadOf` that rewrites the canonical URL would send the
    // fetch or push somewhere the pin does not reach (ssh, or https carrying its own credential):
    // refuse before anything is staged rather than push under that identity (codex r1/r2).
    '  if [ -n "$GHGIT" ]; then while IFS= read -r RW; do RWV=${RW#* }; [ -n "$RW" ] && [ -n "$RWV" ] || continue; case "$GHGIT" in "$RWV"*) echo "deliver: git config rewrites $RWV (a url.*.insteadOf), so the push would not go to $GHGIT with the pinned token; nothing was staged, committed or pushed. Remove the rewrite for this repository, then approve to retry the deliver phase"; exit 1;; esac; done <<GHRW_EOF',
    '$(git config --get-regexp \'^url\\..*\\.(push)?insteadof$\' 2>/dev/null || true)',
    'GHRW_EOF',
    '  fi',
    // The token now lives only in GHT; nothing this script runs that is not a gh or git network
    // call (the npm preflight, git's commit machinery) inherits it.
    '  if [ -n "$GHT" ]; then unset GH_TOKEN; fi',
    'elif [ -n "${GH_ACCOUNT:-}" ]; then',
    // An origin the composer could not read (GHREPO empty) that IS a github.com remote cannot be
    // pinned: refuse rather than push under whatever credential git holds. The glob is loose on
    // purpose — a look-alike host only refuses, it never pins.
    // (crew#2011) Not on a declared host: its own drift check pins origin to that host (a `corp-github.com` host would
    // match this loose glob and refuse a delivery the identity never applied to).
    ...(fHost === '' ? ['  case "$(git remote get-url --push --all origin 2>/dev/null | tr \'A-Z\' \'a-z\' || true)" in *github.com[:/]*) echo "deliver: origin is a github.com remote, but this delivery was composed without reading it, so the push identity $GH_ACCOUNT cannot be pinned; nothing was staged, committed or pushed. Approve to retry once the origin can be read, or reject and relaunch"; exit 1;; esac'] : []),
    glHost === ''
      ? '  echo "deliver: the push identity $GH_ACCOUNT applies to github.com origins only; this origin is not one, so gh and git use their own credentials"'
      : '  echo "deliver: the push identity $GH_ACCOUNT applies to github.com origins only; this origin is on $GLHOST, so glab\'s sign-in for it is used"',
    'fi',
    ...declaredGithubPreflightLines(fHost),
    ...gitlabPreflightLines(glHost),
    // WHO PUSHES, said once. A keyring pin IS its account (the token was read for that login), so
    // there is nothing to compare. An exported GH_TOKEN is the one credential that can belong to
    // someone other than the configured identity: that mismatch is still refused.
    // (crew#2011 C2) On a GitLab host, glab's sign-in for it is the one the merge request opens as; gh and the GitHub push
    // identity play no part.
    ...(glHost !== ''
      ? [
          'L=$(_glab user 2>/dev/null | _gljs login 2>/dev/null || true)',
          'echo "deliver: the merge request opens as ${L:-an unreadable login} (glab\'s sign-in for $GLHOST); the GitHub push identity does not apply to this origin"',
        ]
      : [
      'if [ "$GHPIN" = keyring ]; then L="$GH_ACCOUNT"; echo "deliver: pushing as $GH_ACCOUNT with its own gh token, pinned for this phase (gh\'s active account is not used)"',
      'else',
      // (crew#2011) On a declared GitHub host, gh's login for THAT host is the one the pull request opens as.
      fHost === '' ? '  L=$(_gh api user -q .login 2>/dev/null || true)' : '  L=$(gh api --hostname "$FHOST" user -q .login 2>/dev/null || true)',
      '  if [ "$GHPIN" = exported ] && [ -n "${GH_ACCOUNT:-}" ]; then',
      '    [ "$L" = "$GH_ACCOUNT" ] || { echo "deliver: identity mismatch — the push identity is $GH_ACCOUNT but the exported GH_TOKEN authenticates as ${L:-unreadable}; nothing was staged, committed or pushed. Export $GH_ACCOUNT\'s token as GH_TOKEN in the daemon environment (or unset GH_TOKEN so the phase reads $GH_ACCOUNT\'s own gh token), then approve to retry the deliver phase"; exit 1; }',
      '    echo "deliver: pushing as $L (pinned by GH_TOKEN)"',
      '  elif [ "$GHPIN" = exported ]; then echo "deliver: pushing as ${L:-an unknown login} (pinned by GH_TOKEN)"',
      '  elif [ -n "$L" ]; then echo "deliver: pushing as $L (no push identity configured — not pinned)"',
      '  else echo "deliver: pushing as an unknown login (gh not authenticated; no push identity configured — not pinned)"; fi',
      'fi',
        ]),
    // A pinned github.com delivery fetches from and pushes to GHGIT with the pinned token as git's
    // only credential, so git's configured helpers cannot hand it another account: the cross-check
    // below applies to every OTHER delivery, where git still picks its own credential.
    // (crew#2011 C2) A GitLab delivery fetches from and pushes to GLGIT with glab's sign-in as git's only credential.
    glHost !== ''
      ? 'if [ -n "$GLGIT" ]; then echo "deliver: git fetches and pushes https://$GLHOST/$GLPROJ with glab\'s sign-in (git\'s configured credential helpers are not used)"'
      : 'if [ -n "$GHGIT" ]; then echo "deliver: git fetches and pushes https://github.com/$GHREPO with the same token (git\'s configured credential helpers are not used)"',
    'else',
    // (crew#549 / F-RC1-010) THE CREDENTIAL CROSS-CHECK. `gh api user` says who gh is; it says
    // NOTHING about the credential `git push` will use. On the RC1 rig those two disagreed —
    // `git credential fill` handed git one account while `gh api user` reported another — and the
    // run pushed under an identity the operator had not chosen (or took a 403 that hard-failed
    // it). So ask git itself, for the remote's own host, BEFORE anything is fetched or staged,
    // and REFUSE when both logins are concrete and differ — naming both, whether or not an
    // identity is configured. `GIT_TERMINAL_PROMPT=0` keeps a helperless host from prompting (it
    // errors instead, which reads as unresolved). Only an https remote has a git credential; an
    // ssh or local remote authenticates another way, so the check does not apply and says so.
    // A placeholder username (`x-access-token`, `oauth2`, `token`) identifies a TOKEN, not an
    // account: unresolved, disclosed, never a refusal (the token's own login is what `gh api
    // user` already reported).
    //
    // THE REMOTE'S OWN USERNAME COMES FIRST (codex review on #727). A remote spelled
    // `https://other-bot@github.com/o/r.git` tells git which account to authenticate as, and git
    // uses it whatever the helper would have answered for the bare host. Stripping it and asking
    // only about the host left exactly the defect this guard exists for alive: gh reports
    // `release-bot`, the URL says `other-bot`, the helper agrees with gh, and the push goes out as
    // `other-bot`. So the URL username is read, refused against gh's login when both are concrete,
    // and passed INTO the credential query so the helper answers for the account git will use.
    'RU=$(git remote get-url origin 2>/dev/null || true)',
    'case "$RU" in',
    '  https://*)',
    '    RH=${RU#https://}; RH=${RH%%/*}; RU_USER=""',
    '    case "$RH" in *@*) RU_USER=${RH%@*}; RH=${RH##*@};; esac',
    // A `user:password@host` remote carries the secret in the URL; take the user, never the rest.
    '    case "$RU_USER" in *:*) RU_USER=${RU_USER%%:*};; esac',
    '    case "${RU_USER:-}" in',
    '      ""|x-access-token|oauth2|token|PRIVATE-TOKEN) ;;',
    '      *) if [ -n "$L" ] && [ "$RU_USER" != "$L" ]; then echo "deliver: identity mismatch — gh\'s active login is $L but origin\'s URL authenticates as $RU_USER (https://$RU_USER@$RH/…); nothing was staged, committed or pushed. The push would use $RU_USER, not $L. Point origin at https://$RH/… and pin ONE identity (export GH_TOKEN in the daemon environment, or fix the credential helper for $RH), then approve to retry the deliver phase"; exit 1; fi',
    '         echo "deliver: origin authenticates as $RU_USER (agrees with gh)";; esac',
    '    GC=$(printf "protocol=https\\nhost=%s\\n%s\\n" "$RH" "${RU_USER:+username=$RU_USER}" | GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null | sed -n "s/^username=//p" | head -1 || true)',
    '    case "${GC:-}" in',
    '      "") echo "deliver: git\'s credential identity for $RH is unresolved (no credential helper answered) — the push uses whatever the helper hands git at push time";;',
    '      x-access-token|oauth2|token|PRIVATE-TOKEN) echo "deliver: git\'s credential for $RH is a token ($GC), so it names no account — gh reports ${L:-an unknown login}";;',
    '      *)',
    '        if [ -n "$L" ] && [ "$GC" != "$L" ]; then echo "deliver: identity mismatch — gh\'s active login is $L but git\'s credential for $RH is $GC; nothing was staged, committed or pushed. The push would use $GC, not $L. Pin ONE identity (export GH_TOKEN in the daemon environment, or fix the credential helper for $RH) and approve to retry the deliver phase"; exit 1; fi',
    '        echo "deliver: git\'s credential for $RH is $GC (agrees with gh)";;',
    '    esac;;',
    '  "") echo "deliver: this worktree has no origin remote — no git credential applies";;',
    '  *) echo "deliver: origin is not an https remote — no git credential applies (ssh keys or a local path authenticate the push)";;',
    'esac',
    'fi',
    'fi',
    // crew#1471: L is now known. Read exactly the identities c1 will use, before staging anything.
    ...(opts.deliverAuthorNoreply === true ? [
      'NOREPLY_GITHUB="${GHREPO:-}"',
      'if [ -z "$ADOGIT" ] && [ -z "$NOREPLY_GITHUB" ]; then case "$(git remote get-url --push origin 2>/dev/null | tr \'A-Z\' \'a-z\' || true)" in https://github.com/*|https://*@github.com/*|git@github.com:*|ssh://git@github.com/*|ssh://git@ssh.github.com:443/*) NOREPLY_GITHUB=yes;; esac; fi',
      'if [ -z "$ADOGIT" ] && [ -n "$NOREPLY_GITHUB" ]; then',
      '  [ -n "${L:-}" ] || { echo "deliver: GitHub noreply rule cannot check an unknown push login; nothing was staged, committed or pushed"; exit 1; }',
      `  NA=$(${commitEnv}git var GIT_AUTHOR_IDENT 2>/dev/null | sed -n 's/.*<\\([^>]*\\)>.*/\\1/p' || true)`,
      `  NC=$(${commitEnv}git var GIT_COMMITTER_IDENT 2>/dev/null | sed -n 's/.*<\\([^>]*\\)>.*/\\1/p' || true)`,
      '  NL=$(printf "%s" "$L" | tr \'A-Z\' \'a-z\')',
      '  _noreply() { local E N; E=$(printf "%s" "$1" | tr \'A-Z\' \'a-z\'); case "$E" in "$NL@users.noreply.github.com") return 0;; *+"$NL@users.noreply.github.com") N=${E%+"$NL@users.noreply.github.com"}; case "$N" in ""|*[!0-9]*) return 1;; *) return 0;; esac;; *) return 1;; esac; }',
      '  _noreply "$NA" && _noreply "$NC" || { echo "deliver: GitHub noreply rule requires both author and committer emails to belong to $L; nothing was staged, committed or pushed"; exit 1; }',
      'else echo "deliver: the GitHub noreply rule does not apply to this origin"; fi',
    ] : []),
    // REVISION MODE inputs (DES-L9 / crew#550) — baked at compose time from the resolved PR, each
    // validated against a strict charset before it is spliced into a single-quoted literal. Empty
    // TARGET ⇒ today's new-PR delivery.
    `PRNUM='${prNum}'`,
    `TARGET='${target}'`,
    `PRURL='${prUrl}'`,
    `GHREPO='${ghRepo}'`,
    // R1 (Copilot on crew#736): the card the operator approved named GHREPO; if origin was
    // re-pointed since (the run can wait at its gate for hours), the push would leave for another
    // repository than the one consented to. Refuse before anything is fetched, staged or pushed.
    // The URL is PARSED, not globbed (codex review, HIGH: `*github.com/o/r` also matched
    // `https://evil.example/github.com/o/r` and `git@evilgithub.com:o/r`): the host — userinfo and
    // port stripped, lowercased — must be exactly github.com and the path exactly GHREPO (a
    // trailing `/` or `.git` dropped). The URL itself (it may carry a token) is never printed.
    // EVERY push URL is checked (`--all`): `git push origin` pushes to each `remote.origin.pushurl`,
    // so a second one would receive the branch unnamed (Copilot on crew#736). The host must be
    // github.com or ssh.github.com — the same two `githubRepoOf` names a repository for.
    'if [ -n "$GHREPO" ]; then',
    "  GL=$(printf '%s' \"$GHREPO\" | tr 'A-Z' 'a-z'); ODRIFT=''; OANY=''",
    '  while IFS= read -r OU; do',
    '    [ -n "$OU" ] || continue; OANY=1',
    '    case "$OU" in',
    '      *://*) OH=${OU#*://}; OH=${OH%%/*}; OH=${OH##*@}; OH=${OH%%:*}; OP=${OU#*://*/};;',
    '      *) OH=${OU%%:*}; OH=${OH##*@}; OP=${OU#*:};;',
    '    esac',
    // GitHub owner/repo names are case-insensitive: compare lowercased, keep GHREPO's spelling
    // for `--repo` (codex review, MEDIUM). An absolute scp path (`git@github.com:/o/r`) is the same
    // repository: the leading `/` goes.
    "    OH=$(printf '%s' \"$OH\" | tr 'A-Z' 'a-z'); OP=$(printf '%s' \"$OP\" | tr 'A-Z' 'a-z'); OP=${OP#/}; OP=${OP%/}; OP=${OP%.git}",
    '    case "$OH" in github.com|ssh.github.com) [ "$OP" = "$GL" ] || ODRIFT=1;; *) ODRIFT=1;; esac',
    '  done <<GHREPO_URLS',
    '$(git remote get-url --push --all origin 2>/dev/null || true)',
    'GHREPO_URLS',
    '  if [ -n "$ODRIFT" ] || [ -z "$OANY" ]; then echo "deliver: origin no longer points at $GHREPO (or also pushes elsewhere), the repository this delivery was approved for — nothing was staged, committed or pushed. Point origin back at $GHREPO alone, or reject and relaunch against the new remote"; exit 1; fi',
    'fi',
    ...declaredGithubDriftLines(fHost),
    ...gitlabDriftLines(glHost),
    // (a) The run branch: wicked/<worktree-basename> (the engine names run worktrees by run id),
    // falling back to the currently checked-out branch when that ref does not exist.
    'R=$(basename "$PWD")',
    'B="wicked/$R"',
    'git rev-parse --verify "$B" >/dev/null 2>&1 || B=$(git branch --show-current)',
    // Derive origin's default branch FIRST — the refusal below must cover a repo whose
    // default is trunk/develop/anything, not just main/master (Copilot on #303).
    // (crew#720) Azure DevOps: fetched from the validated canonical URL with the scoped header, into
    // origin's own tracking refs — never through origin's configured URLs (an ssh origin included).
    `if [ -n "$ADOGIT" ]; then _gnet fetch -q "$ADOGIT" '+refs/heads/*:refs/remotes/origin/*' || { VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: Azure DevOps refused the fetch of $ADOWEB (above) — check that the credential can read the repository, or a proxy or CA set only in this repository's git config (move it to the environment or the global git config); nothing was staged, committed or pushed; approve to retry the deliver phase; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; }; elif [ -n "$GHGIT" ]; then _gnet fetch -q "$GHGIT" '+refs/heads/*:refs/remotes/origin/*' || { VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: GitHub refused the fetch of https://github.com/$GHREPO as $L (above) — check that the credential can read the repository, or a proxy or CA set only in this repository's git config (move it to the environment or the global git config); nothing was staged, committed or pushed; approve to retry the deliver phase; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; };${glFetchArm} else git fetch origin; fi`,
    // …the way the ENGINE derives it (wicked-core `deliver_lift.rs`, review F-527-003): origin/HEAD
    // when it resolves to a commit — a DANGLING origin/HEAD (the remote's default branch renamed or
    // deleted since the clone) is tolerated — else origin/main, else origin/master, else origin/main
    // for the refusal texts. A repo whose base is origin/master must never read as a moved base.
    'D=$(git symbolic-ref -q --short refs/remotes/origin/HEAD || true)',
    'if [ -z "$D" ] || ! git rev-parse --verify -q "$D^{commit}" >/dev/null; then if git rev-parse --verify -q origin/main^{commit} >/dev/null; then D=origin/main; elif git rev-parse --verify -q origin/master^{commit} >/dev/null; then D=origin/master; else D=origin/main; fi; fi',
    'DEF="${D#origin/}"',
    // (b) Refuse the repo's own default branch (by derived name), the classic names, and an
    // empty name (detached HEAD), which would otherwise turn the push into a garbage ref.
    'case "$B" in ""|main|master|"$DEF") echo "deliver: refusing to push branch \'$B\' — the deliver phase only pushes run branches, never the default branch"; exit 1;; esac',
    // The commit below writes to whatever HEAD is, while the push sends $B. When those differ
    // (a `wicked/<run-id>` ref exists but is NOT what this worktree has checked out) committing
    // would put one branch's work on another and push a branch that never saw it. Refuse instead.
    'C=$(git branch --show-current)',
    '[ "$C" = "$B" ] || { echo "deliver: the worktree is on \'$C\' but the run branch is \'$B\' — refusing to commit one branch\'s work onto another; nothing was pushed"; exit 1; }',
    // REVISION MODE (DES-L9 / crew#550): the run was based on origin/$TARGET — the open PR's head.
    // The target must still exist and must still be an ANCESTOR of the run branch: a head that
    // moved since the mint (another push to the PR) cannot be fast-forwarded to $B, and a re-push
    // could never succeed — so this is a REFUSAL before staging (no LIFT-CONFLICT marker; the
    // operator launches a new revision on the current head or rebases by hand), not a strand. The
    // short trailing `deliver:` line survives the engine's tail-250 excerpt after the fetch chatter
    // (review F-527-001), so crew classifies it. The default branch can never be a revision target.
    'if [ -n "$TARGET" ]; then',
    '  case "$TARGET" in ""|main|master|"$DEF") echo "deliver: refusing to revise pull request #$PRNUM — its head branch \'$TARGET\' is the default branch; nothing was staged, committed or pushed"; exit 1;; esac',
    // Asked of the REMOTE (`ls-remote`), not of the clone's `origin/*` refs — a plain fetch never
    // prunes a branch deleted after the PR merged, so the local ref would still resolve and the
    // push would silently RE-CREATE the branch under a closed PR.
    '  _gnet ls-remote --exit-code --heads "${NETGIT:-origin}" "$TARGET" >/dev/null 2>&1 && git rev-parse --verify -q "origin/$TARGET^{commit}" >/dev/null || { echo "deliver: pull request #$PRNUM\'s branch origin/$TARGET no longer exists on the remote; nothing was staged, committed or pushed"; exit 1; }',
    '  git merge-base --is-ancestor "origin/$TARGET" "$B" || { echo "deliver: pull request #$PRNUM\'s branch moved since this run based on it (origin/$TARGET is no longer an ancestor of $B); nothing was staged, committed or pushed — launch a new revision on the current head, or rebase $B onto origin/$TARGET by hand and approve to retry"; echo "deliver: pull request #$PRNUM\'s branch moved — refused; nothing was pushed"; exit 1; }',
    'fi',
    // (a2) VERIFIED-BASE PIN (wicked-core#431 / #433). Before this script runs, the engine LIFTED the
    // run's work onto the remote default branch's tip and re-ran the repository's checks when the
    // lift changed the tree; it hands the tip it verified against as WICKED_DELIVER_VERIFIED_BASE
    // (absent when its lift was skipped — no remote, no default ref, a branch carrying its own
    // commits — and on a post-hoc `POST /runs/:id/deliver`, which has no engine verification to pin
    // to). The engine's fetch and this script's fetch are two moments: a remote that advances in
    // between would make the rebase below carry the base PAST what was verified — F-3R2-013's
    // verified≠delivered gap, one window later. So when the pin is set and origin/<default> no
    // longer resolves to it, REFUSE, here, before anything is staged or committed: the worktree
    // stays exactly as the engine left it, so an approved retry re-lifts onto the new tip and
    // re-verifies from scratch. Deliberately NO LIFT-CONFLICT marker (see
    // DELIVER_BASE_MOVED_MARKER). An unresolvable default ref with the pin set refuses the same way
    // (fail closed): the script cannot prove the base it is about to rebase onto. The MARKER TRAILS
    // the line (review F-527-001): the engine keeps head-150 + tail-250 chars of the WHOLE output, and
    // this line follows the fetch's chatter, so a marker at its head would be elided while a trailing
    // one always lands in the tail — as the LIFT-CONFLICT push-failure line below already does.
    // (wicked-crew#2098) Revision mode too: the engine checks a revision against the default tip it
    // fetched (wicked-core#2098) and pins that tip. Main that moved since could conflict with the
    // PR, and revision mode fast-forwards with no rebase, so a moved tip is refused the same way.
    'if [ -n "${WICKED_DELIVER_VERIFIED_BASE:-}" ]; then',
    '  T=$(git rev-parse --verify -q "$D^{commit}" || true)',
    `  [ "$T" = "$WICKED_DELIVER_VERIFIED_BASE" ] || { echo "deliver: the engine verified this work against $WICKED_DELIVER_VERIFIED_BASE but $D is now \${T:-unresolvable} — refusing to rebase past the verified base; approve to retry the deliver phase (the engine lifts onto the new tip and re-runs the repository checks before pushing). Nothing was staged, committed or pushed; ${DELIVER_BASE_MOVED_MARKER} ($D now \${T:-unresolvable}, verified $WICKED_DELIVER_VERIFIED_BASE)"; exit 1; }`,
    'fi',
    // A failed PUSH happens after the product was committed. Keep its worktree from being reaped
    // by leaving this reserved, untracked recovery sentinel; it is removed HERE (before staging)
    // so a normal delivery never sees it, and a retry removes it before another attempt (crew#432).
    `S=${DELIVER_STRANDED_SENTINEL}`,
    'rm -f -- "$S"',
    // (c1) COMMIT THE RUN'S WORK (crew#317). Agents write files; they do not commit — which is
    // the premise of core#291 and the reason `d1bc72c2` pushed a branch identical to origin/main.
    // The run worktree belongs to the operator's clone. crew#1667: pin the identities read at
    // compose when they resolved; otherwise git's own config decides and refuses without one.
    // The card names the author. Staging is two passes:
    // tracked changes always ride; untracked paths ride UNLESS a scratch/key-material classifier excludes
    // them — and every exclusion is reported loudly (crew#434).
    //
    // (c1-text) THE PR TITLE + BODY AND THE COMMIT MESSAGE (crew#524 / F-3R2-014). `--fill` gave
    // wicked-studio#249 a title cut mid-word and an EMPTY body. The text now comes from the run:
    // the script asks the daemon that launched it for its text (`POST /deliver/text`, crew#1885),
    // composed from the persisted run record (phases + seats + gate outcomes, repo checks with exit
    // codes, the evaluator verdict, the run link). The launch-time composition embedded below
    // (intent, `Fixes #N`, run id, phase list) is used only when no daemon origin was known (a
    // CLI-driven launch); a known daemon that does not answer with the record refuses the delivery
    // (crew#1885: the embedded text knows none of the run's assurance lines). Either way the text
    // is FRAMED the same (line 1 title, line 2 blank, then the body), it is the commit message
    // verbatim (`git commit -F`: git takes the first paragraph as the subject), and the PR is
    // opened with `--title` + `--body-file` from it. WHICH text was used is always said in the
    // output — every branch below prints its reason (Copilot on #525): no origin known, no curl,
    // the daemon did not answer, or the run record was fetched.
    // Cleaned up by the `_outcome` EXIT trap installed at the top (crew#739).
    // The Azure DevOps preamble may already have made it (its helper lives there).
    '[ -n "$TD" ] || TD=$(mktemp -d "${TMPDIR:-/tmp}/wicked-deliver.XXXXXX")',
    // One URL path segment, RFC 3986: unreserved bytes verbatim, everything else `%XX` (byte-wise
    // under LC_ALL=C so multibyte characters encode per byte, as a URL requires). Used only when
    // the composer did not bake the launch id in (Copilot on #525: `/`, `#`, `?` in an id must
    // not change the request path).
    "_urlenc() { local LC_ALL=C s=\"$1\" out=\"\" i c; for ((i=0; i<${#s}; i++)); do c=\"${s:i:1}\"; case \"$c\" in [A-Za-z0-9._~-]) out+=\"$c\";; *) out+=$(printf '%%%02X' \"'$c\");; esac; done; printf '%s' \"$out\"; }",
    `RUNID='${runIdSegment}'`,
    '[ -n "$RUNID" ] || RUNID=$(_urlenc "${B#wicked/}")',
    // Is the fetched text FRAMED as promised — non-empty title line, blank line 2, a non-empty body?
    // Anything else (a proxy page, a stale endpoint's JSON, a bare title) is not the run record
    // and must not become the PR text (Copilot on #525).
    "_framed() { [ -s \"$1\" ] && [ -n \"$(sed -n 1p \"$1\")\" ] && [ -z \"$(sed -n 2p \"$1\")\" ] && [ -n \"$(sed -n '3,$p' \"$1\" | tr -d '[:space:]' | head -c 1)\" ]; }",
    `API='${api}'`,
    `${DELIVER_KEY_FILE_VAR}=${shellSingleQuote(keyFile)}`,
    // (e2e-1105 F4c) Set only when the text below is the run record: only that text may replace an
    // existing PR's description (the launch-time fallback knows no correction given since).
    "FROMRUN=''",
    // (crew#1885) With a daemon known, the text MUST be the run record's: only it carries the run's assurance lines
    // (stand-ins, reduced assurance, the QE decision, floor overrides), and the launch-time text cannot know them. So
    // a record this script cannot read refuses here, before anything is staged, committed or pushed, as a refused
    // push does (`rejected`, the work kept, approve to retry). The script asks with its read key (`POST /deliver/text`),
    // which needs no operator bearer, so `auth: required` reads it too. The key is read from its 0600 file by the
    // shell's own `read` and reaches curl's stdin from the shell's own `printf`: no program started here has it in its
    // arguments (the script text is `bash -lc`'s argv, so it names only the file).
    `_norecord() { VERDICT=rejected; : > ${DELIVER_STRANDED_SENTINEL} || true; echo "deliver: $1, so the pull request could not say how this run was checked (stand-ins, reduced assurance, the QE decision, floor overrides); a PR without that is not opened. Nothing was staged, committed or pushed and the work stays in the worktree; once the daemon at $API answers, approve to retry the deliver phase, or, if the run has already ended, deliver it again from its run page (a post-hoc delivery, which reads the record itself). ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; }`,
    'if [ -z "$API" ]; then',
    '  echo "deliver: no daemon origin was known when this run launched — using the launch-time PR text"',
    'elif ! command -v curl >/dev/null 2>&1; then',
    '  _norecord "curl is not available in this shell to read the run record"',
    `elif ! { [ -n "$${DELIVER_KEY_FILE_VAR}" ] && IFS= builtin read -r DKEY < "$${DELIVER_KEY_FILE_VAR}"; } 2>/dev/null; then`,
    '  _norecord "this script\'s read key for the daemon could not be read"',
    // `--noproxy "*"`: the daemon is loopback; an operator shell's http_proxy must not swallow it. The body is JSON
    // as written (RUNID is one percent-encoded segment, `[A-Za-z0-9._~%-]`, and the key is hex).
    `elif builtin printf '{"run":"%s","key":"%s"}' "$RUNID" "$DKEY" | curl -fsS -m 20 --noproxy "*" -H "Accept: text/plain" -H "Content-Type: application/json" --data-binary @- "$API/api/v1/deliver/text" -o "$TD/text" 2>/dev/null && _framed "$TD/text"; then`,
    '  echo "deliver: PR text composed from the run record ($API)"; FROMRUN=1',
    'else',
    '  rm -f "$TD/text"',
    '  _norecord "the daemon at $API did not answer with the run record"',
    'fi',
    'if [ ! -s "$TD/text" ]; then',
    // The delimiter is chosen so no line of the text equals it (heredocDelimiter) — the text,
    // title line included, is never filtered.
    `  cat > "$TD/text" <<'${heredoc}'`,
    ...fallbackLines,
    heredoc,
    'fi',
    'TITLE=$(sed -n 1p "$TD/text")',
    `cat > "$TD/subject" <<'${subjectHeredoc}'`,
    ...subjectLines,
    subjectHeredoc,
    `cat > "$TD/fbtitle" <<'${subjectHeredoc}'`,
    ...fallbackTitleLines,
    subjectHeredoc,
    // The subject for the title actually used: the composed one when the daemon's title is the
    // embedded fallback's; else (the daemon titled it differently) a plain word-boundary cut at 72.
    'if [ "$(cat "$TD/fbtitle")" != "$TITLE" ]; then printf \'%s\\n\' "$TITLE" | awk \'{ if (length($0) <= 72) print; else { s = substr($0, 1, 71); sub(/ [^ ]*$/, "", s); print s "…" } }\' > "$TD/subject"; fi',
    // The commit message: the text verbatim when its title fits the subject width, else the 72-column
    // subject, a blank line, then the text (whose first line is the full title) — crew#550.
    'if [ "$(cat "$TD/subject")" = "$TITLE" ]; then cp "$TD/text" "$TD/commit"; else { cat "$TD/subject"; echo; cat "$TD/text"; } > "$TD/commit"; fi',
    "sed '1,2d' \"$TD/text\" > \"$TD/body\"",
    // (c0) DELIVER PREFLIGHT (crew#426) — a governed run that bumps an internal WORKSPACE package's
    // version (e.g. packages/crew-api-types) leaves its version-derived codegen AND the lockfile
    // stale. A per-run worktree is provisioned with `git worktree add` alone — no `node_modules` —
    // so the version-stamping generators resolve the PARENT checkout's node_modules (its UN-bumped
    // version) and nothing ever re-syncs package-lock.json to the worktree's own package.json. CI
    // then reddens on the delivered PR: `endpoint-manifest.test.ts` fails once CI's `npm ci` relinks
    // api-types to the worktree's bumped version and the committed manifest disagrees, and the
    // lockfile↔package.json drift is a latent install hazard (a repo that pins the dep instead of `*`
    // would fail `npm ci` outright). This blocks EVERY governed run that changes an API field. Re-sync
    // BOTH here, BEFORE the commit, so the tracked-only staging below stages the regenerated
    // endpoint-manifest.json, the generated api-sample test, and the re-synced package-lock.json.
    //
    // Scoped to the CREW WORKSPACE — the whole preflight (lockfile re-sync AND codegen) runs only
    // when the root package.json + package-lock.json AND packages/crew + packages/crew-api-types are
    // present. `deliverPrScript` is otherwise repo-agnostic, so a bare `npm install` on any repo that
    // merely happens to carry a root lockfile would run its install-time scripts, add latency, and —
    // worse — strand an otherwise-deliverable run whose external deps are not cached under a
    // restricted network (Copilot, crew#428). The #426 invariant only applies to crew's own codegen,
    // so gate the entire block on crew's machinery; every other repo is a byte-for-byte NO-OP. For the
    // crew workspace it is also unchanged when nothing was bumped (an already-in-sync `npm install`
    // rewrites neither the lockfile nor the codegen). `npm install` (never `npm ci`, which cannot
    // re-sync a lockfile and would itself fail on a pinned-dep mismatch) re-syncs the lockfile;
    // `--prefer-offline` keeps it off the registry
    // for a workspace-internal bump (no new tarball to fetch), so a restricted network does not fail
    // delivery. A genuine failure of a step that DID apply stays LOUD (no LIFT-CONFLICT marker →
    // terminal run failure), preserving the phase's refusal posture — the preflight adds no new strand.
    //
    // (c0-guard) THE PREFLIGHT MUST NOT WEAKEN THE VERIFIED TREE (wicked-core#433 review addendum).
    // The engine verified the worktree BEFORE this script runs; the re-sync above runs AFTER it. If
    // the regeneration changes any file, the tree that would ship is no longer the tree the
    // repository's checks certified. So the worktree CONTENT is snapshotted as a tree id before and
    // after (through a scratch index — the real index is untouched) and compared. An engine-driven
    // delivery (a Tool unit; WICKED_DELIVER_POSTHOC unset) REFUSES on a change and names the files.
    // The regenerated files stay in the worktree, so the remedy is simply to approve the retry: the
    // engine re-verifies the changed tree (tree ≠ recorded verified tree ⇒ the checks run) before
    // this script runs again, and the retry's preflight regenerates nothing. The crew#426 repair
    // thus costs one gate approval on an engine-driven run and ships verified. A post-hoc lift
    // (WICKED_DELIVER_POSTHOC=1, `POST /runs/:id/deliver`) has no engine verification to protect and
    // keeps the crew#426 behaviour — but SAYS which tracked files it regenerated, so the PR reviewer
    // sees it. Deliberately NO LIFT-CONFLICT marker: a regenerated tree is not a recoverable strand.
    // The scratch index is SEEDED from HEAD before `add -A` (review F-527-007), so a tracked path a
    // `.gitignore` also matches is still in both snapshots and its regeneration is seen; a git failure
    // is loud (no swallowed stderr — a partial snapshot on both sides would compare equal).
    '_tree() { rm -f "$TD/preidx"; GIT_INDEX_FILE="$TD/preidx" git read-tree HEAD && GIT_INDEX_FILE="$TD/preidx" git add -A -- . && GIT_INDEX_FILE="$TD/preidx" git write-tree; }',
    'if [ -f package.json ] && [ -f package-lock.json ] && [ -f packages/crew/package.json ] && [ -f packages/crew-api-types/package.json ]; then',
    '  T0=$(_tree) || { echo "deliver: could not snapshot the worktree before the preflight; nothing was staged, committed or pushed"; exit 1; }',
    '  npm install --prefer-offline --no-audit --no-fund',
    '  npm run manifest:endpoints -w packages/crew',
    '  npm run generate:api-tests -w packages/crew',
    '  T1=$(_tree) || { echo "deliver: could not snapshot the worktree after the preflight; nothing was staged, committed or pushed"; exit 1; }',
    '  if [ "$T0" != "$T1" ]; then',
    '    CH=$(git diff-tree -r --name-only "$T0" "$T1" | tr "\\n" " ")',
    // The marker TRAILS the line, followed by the file list, so both survive the engine's tail-250
    // excerpt after the install/codegen chatter (review F-527-001).
    `    if [ -z "\${WICKED_DELIVER_POSTHOC:-}" ]; then echo "deliver: the crew#426 lockfile/codegen re-sync CHANGED the worktree after the engine verified it — refusing to push a tree the engine did not verify. The regenerated files are left in the worktree (unstaged); approve to retry the deliver phase: the engine re-verifies the changed tree first and this script then delivers it (a second regeneration changes nothing). Nothing was staged, committed or pushed; ${DELIVER_PREFLIGHT_CHANGED_MARKER}: \${CH}"; exit 1; fi`,
    '    echo "deliver: preflight regenerated tracked files on a post-hoc lift (no engine verification to protect): $CH"',
    '  fi',
    'fi',
    // (c1a) TRACKED CHANGES ALWAYS RIDE. `git add -u` stages every modification/deletion to an
    // already-tracked path (the run's product for that class), including the crew#426 preflight's
    // regenerated, already-tracked lockfile/manifest/codegen above.
    'git add -u',
    // (c1b) UNTRACKED PATHS — the crew#434 classifier. `git add -A` swept EVERY non-ignored
    // untracked path into the governed PR, so a repo whose `.gitignore` missed its own test
    // scratch (a `bus.db`, a `socket.path` with a username, `.webm`/`.gif` recordings) leaked ~31
    // files into a run's PR. The fix cannot lean on the target repo's `.gitignore` being right, so
    // each untracked candidate (`git ls-files --others --exclude-standard` — gitignore honored
    // first, NUL-delimited so odd names survive) is classified per-file: it is staged (it is the
    // run's deliberately-produced product) UNLESS it looks like scratch or key material —
    //   • denylisted name/extension: databases (.db/.sqlite*), sockets (.sock), pids (.pid),
    //     dotenv (.env*), recordings (.gif/.webm/.mp4/.mov), key material
    //     (*.pem/*.key/*.p12/*.pfx/id_rsa*/*credentials*);
    //   • a basename containing `socket` (covers `socket.path`, which has no fixed extension);
    //   • a path under an obvious scratch/cache dir (tmp/ .tmp/ scratch/ .cache/ coverage/) or
    //     a `.DS_Store`;
    //   • any otherwise-unrecognised file larger than 1 MiB (a generic net for future scratch).
    // EVERYTHING ELSE RIDES — the floor's job is hygiene, not taste; an allowlist would silently
    // drop a legitimate new asset. This is a GUARD, NOT A SILENT DROP (the issue's own words):
    // every excluded path is printed with its reason, so a clean delivery that skipped files is
    // still fully auditable in the phase output (retained + served on the run wire), never
    // laundered. `git add` here never touches the untracked recovery sentinel: it was removed
    // above, before this pass.
    //
    // F-BM-002 (crew#579): the top-level scratch DIRECTORIES — the engine's own `tmp/` (the
    // repo-checks floor's `tmp/wicked-checks`, the worker's pytest temp, node's compile cache; 35 k
    // files on one benchmark run) and the other four — are excluded AT ENUMERATION with git
    // pathspecs and reported ONCE with a count, never walked file-by-file with a fork per file.
    // The per-file `*/tmp/*` arm below still catches a nested scratch dir.
    //
    // crew#861 (S17b F14): a creator's read-only re-verify left `.vitest/json/output.json` (2.3 MB, a
    // vitest JSON reporter's output) untracked at a studio worktree root. The size net would have
    // caught THAT file, but a smaller reporter file, a `playwright-report/`, a `test-results/`, an
    // un-ignored `node_modules/` or a stray `*.log` would have ridden — so the test-runner / build-
    // tool output directories are a named class (`tool-artifact-dir`, excluded at enumeration like
    // the scratch dirs, counted once) and `*.log` is `tool-artifact-name`. The repository's own
    // ignore rules are honoured FIRST (`--exclude-standard`), and what they skipped is said too: the
    // gitignored entries are counted (`--ignored --directory`, one entry per ignored directory) and
    // named in the output. And "says what it skipped" reaches the READER, not only the phase log:
    // every exclusion is collected and spliced into the PR body and the commit message as a
    // `## Not shipped` section before the footer (below, after staging).
    `for SD in ${[...SCRATCH_DIRS, ...TOOL_ARTIFACT_DIRS].join(' ')}; do`,
    `  case "$SD" in ${SCRATCH_DIRS.join('|')}) DR="scratch-dir";; *) DR="tool-artifact-dir";; esac`,
    '  if [ -d "$SD" ]; then N=$(git ls-files --others --exclude-standard -- "$SD" | wc -l | tr -d " "); if [ "${N:-0}" -gt 0 ]; then echo "deliver: EXCLUDED ($DR): $SD/ ($N files)"; printf "%s %s\\n" "$DR" "$SD/ ($N files)" >> "$TD/excluded"; fi; fi',
    'done',
    'while IFS= read -r -d "" F; do',
    '  [ -n "$F" ] || continue',
    '  BN=${F##*/}; RN=""',
    // The recovery sentinel is removed above, so this arm is the ONE predicate's first rule, kept
    // here so `deliverExclusionByName` and this classifier stay the same ladder (N2).
    '  [ "$F" = "$S" ] && RN="delivery-sentinel"',
    // Classify on a LOWERCASED basename so DEPLOY.KEY / .ENV / SOCKET.PATH cannot bypass the
    // denylist by case (review, #439).
    '  LBN=$(printf "%s" "$BN" | tr "[:upper:]" "[:lower:]")',
    // crew#901: an env TEMPLATE is a product (a README points at it; MCPS-1004 requires one) when
    // it holds no value — every line blank, a comment, or `NAME=` with an empty or `<placeholder>`
    // value. One real value (or an unreadable file) and it is excluded; either way the denylist's
    // `*.env.*` arm is not what decides it. Same rule as `deliverExclusionReason`. An EMPTY file is
    // value-free by definition, and is tested apart: BSD grep's `-q -v` answers 0 on an empty file.
    `  ENVT=""; case "$LBN" in *.env.example|*.env.sample|*.env.template) ENVT=1; if [ ! -r "$F" ] || { [ -s "$F" ] && grep -q -v -E ${shellSingleQuote(ENV_TEMPLATE_SAFE_LINE_ERE)} -- "$F"; }; then RN="env-template-with-values"; fi;; esac`,
    '  [ -n "$ENVT" ] || case "$LBN" in',
    '    *.db|*.db-wal|*.db-shm|*.sqlite|*.sqlite2|*.sqlite3|*.sqlite-wal|*.sqlite-shm|*.sock|*.pid|*.env|*.env.*|.envrc|*.gif|*.webm|*.mp4|*.mov|*.pem|*.key|*.p12|*.pfx|id_rsa*|*credentials*) RN="denylisted-name";;',
    '  esac',
    '  case "$LBN" in *socket*) [ -n "$RN" ] || RN="socket-name";; esac',
    '  [ "$BN" = ".DS_Store" ] && [ -z "$RN" ] && RN="ds-store"',
    `  case "/$F" in ${SCRATCH_DIRS.map((d) => `*/${d}/*`).join('|')}) [ -n "$RN" ] || RN="scratch-dir";; esac`,
    `  case "/$F" in ${TOOL_ARTIFACT_DIRS.map((d) => `*/${d}/*`).join('|')}) [ -n "$RN" ] || RN="tool-artifact-dir";; esac`,
    '  case "$LBN" in *.log) [ -n "$RN" ] || RN="tool-artifact-name";; esac',
    '  if [ -z "$RN" ]; then SZ=$(wc -c < "$F" 2>/dev/null || echo 0); [ "${SZ:-0}" -gt 1048576 ] && RN="oversize-1mib"; fi',
    // The record line is ONE line whatever the name holds: a newline / CR / tab in a path is folded to
    // `?` so a crafted file name cannot start a new bullet or heading in the PR body (codex r1).
    // A path under a NESTED scratch or tool-artifact directory is recorded only up to that directory
    // (`pkg/tmp/…`, once), whichever rule excluded it, as the top-level ones are counted at
    // enumeration: what lies below it is a tool's own naming (a Claude temp dir is a slug of the
    // worktree's absolute path), and this record is spliced into the PR body and the commit message
    // (wicked-core#1573). It is cut after the fold, so a newline cannot split it. The phase output
    // keeps the full name.
    `  if [ -n "$RN" ]; then echo "deliver: EXCLUDED ($RN): $F"; HL="$RN $(printf "%s" "$F" | tr "\\n\\r\\t" "???" | sed -E ${shellSingleQuote(`s#(^|/)(${[...SCRATCH_DIRS, ...TOOL_ARTIFACT_DIRS].map((d) => d.replace(/\./g, '\\.')).join('|')})/.*$#\\1\\2/…#`)})"; grep -qxF -- "$HL" "$TD/excluded" 2>/dev/null || printf "%s\\n" "$HL" >> "$TD/excluded"; else git add -- "$F"; fi`,
    `done < <(git ls-files --others --exclude-standard -z -- . ${[...SCRATCH_DIRS, ...TOOL_ARTIFACT_DIRS].map((d) => `':(exclude)${d}'`).join(' ')})`,
    // (c1c) WHAT THE REPOSITORY'S OWN IGNORE RULES SKIPPED (crew#861) — never staged (the pass above
    // honours them), but SAID: one entry per ignored directory (`--directory`), so an installed
    // `node_modules/` is one line, not a walk. Named in the output (first 10) and counted in the body.
    // Streamed to a file, never held in a shell variable (codex r1): a repo with many ignored files
    // outside an ignored directory must not balloon the shell.
    'git ls-files --others --ignored --exclude-standard --directory -z -- . | tr "\\n\\0" "?\\n" | sed "/^$/d" > "$TD/ignored" || true',
    'NI=$(wc -l < "$TD/ignored" | tr -d " ")',
    'if [ "${NI:-0}" -gt 0 ]; then echo "deliver: SKIPPED $NI gitignored (never staged): $(head -n 10 "$TD/ignored" | tr "\\n" " ")$([ "$NI" -gt 10 ] && echo "…")"; else NI=0; fi',
    // (c1d) SAY WHAT WAS LEFT BEHIND WHERE THE REVIEWER READS (crew#861): a `## Not shipped` section
    // — each excluded path with its reason (first 40; the output has them all) and the gitignored
    // count — spliced into the PR body AND the commit message immediately before the footer's `---`
    // (the LAST such line: the composer's footer; a `---` inside the intent is never the last). The
    // `Delivered-By:` trailer stays the final paragraph. Backticks are dropped from a path so the
    // code span cannot be broken. Nothing to report ⇒ no section (the common case reads as before).
    "_splice() { awk -v sec=\"$2\" 'BEGIN { while ((getline l < sec) > 0) s = s l \"\\n\" } { a[NR] = $0; if ($0 == \"---\") last = NR } END { for (i = 1; i <= NR; i++) { if (i == last) printf \"%s\", s; print a[i] } if (!last) printf \"%s\", s }' \"$1\" > \"$1.new\" && mv \"$1.new\" \"$1\"; }",
    'if [ -s "$TD/excluded" ] || [ "$NI" -gt 0 ]; then',
    `  { echo '${DELIVER_NOT_SHIPPED_HEADING}'; echo; echo "_Untracked paths the deliver phase found in the worktree and did NOT commit — they match the repository's ignore rules or the scratch / tool-artifact / key-material classifier (crew#434, crew#861). They are still in the worktree; the phase output names every one._"; echo;`,
    '    if [ -s "$TD/excluded" ]; then head -n 40 "$TD/excluded" | while read -r RN P; do echo "- \\\`$(printf "%s" "$P" | tr -d "\\\`")\\\` — $RN"; done; NE=$(wc -l < "$TD/excluded" | tr -d " "); [ "$NE" -gt 40 ] && echo "- … and $((NE - 40)) more excluded paths (see the deliver phase output)"; fi',
    '    [ "$NI" -gt 0 ] && echo "- $NI gitignored entr$([ "$NI" -eq 1 ] && echo y || echo ies) (\\\`git ls-files --others --ignored --directory\\\`) — never staged"',
    '    echo; } > "$TD/notshipped"',
    '  _splice "$TD/body" "$TD/notshipped"; _splice "$TD/commit" "$TD/notshipped"',
    'fi',
    // Only commit when something is staged — a run that committed incrementally (core#280's
    // liveness contract) leaves a clean tree and must not gain an empty commit here.
    // `--cleanup=whitespace`, NOT git's default for `-F`: an operator/repo `commit.cleanup=strip`
    // would otherwise treat every `## Intent` / `## Run` / `## Phases` heading as a `#` comment and
    // strip it from the commit body (review W3-K1).
    `git diff --cached --quiet || ${commitEnv}git commit -q --cleanup=whitespace -F "$TD/commit"`,
    // (EX-04) The run's work as it stands, before any lift moves it — the post-hoc label's old tree.
    'TB=$(git rev-parse --verify -q "$B^{tree}" || true)',
    // (c2) NOTHING TO DELIVER — no staged work AND no commits of its own. Fail LOUDLY before the
    // remote is touched: an empty ref pushed under a run id is worse than a failed phase.
    'if [ -n "$TARGET" ]; then A=$(git rev-list --count "origin/$TARGET..$B"); [ "$A" -ge 1 ] || { echo "deliver: nothing to deliver — the run added no commit on top of PR #$PRNUM"; exit 1; }; else',
    'A=$(git rev-list --count "$D..$B")',
    '[ "$A" -ge 1 ] || { echo "deliver: nothing to deliver — the run produced no committed change ($B is not ahead of $D); nothing was pushed"; exit 1; }',
    'fi',
    // (c3) Rebase onto origin's default branch so the PR opens mergeable — NEW-PR mode only: a
    // revision keeps the PR's own history and pushes its commits on top of the PR head as-is.
    //
    // crew#418 B — the CHANGELOG collision magnet: two runs that both append to CHANGELOG's
    // `[Unreleased]` section conflict on the rebase BY CONSTRUCTION, though their added bullet
    // lines never truly disagree. A conflict whose conflicted paths are ALL `CHANGELOG.md`
    // (matched by basename) is resolved by placing the run's additive Unreleased lines after
    // main's entries in their matching subsections, and the rebase continues. This is scoped to
    // the changelog and touches NOTHING else: a conflict in any other file is left exactly as
    // loud as before (the "never weaken rebase loudness for non-changelog files" rule).
    //
    // crew#418 A — a conflict that is NOT changelog-only (or cannot be resolved safely) is a
    // real LIFT collision: abort the rebase (nothing pushed; the abort leaves the worktree on the
    // pre-rebase branch tip, not mid-rebase) and exit carrying DELIVER_LIFT_CONFLICT_MARKER. The
    // run's committed work is safe on its branch, so crew reinterprets THIS refusal as `completed`
    // + `delivery: 'stranded'` (recoverable via POST /runs/:id/deliver) rather than a run failure.
    REBASING_LINE,
    'if [ -z "$TARGET" ]; then',
    'if ! git rebase "$D" "$B"; then',
    // A rebase that failed WITHOUT leaving in-progress state never started — a preflight error
    // (bad ref, unexpected worktree state), not a conflict. Fail LOUD rather than fall through to
    // the push as if the rebase had succeeded; nothing was pushed.
    '  if ! _rebasing; then echo "deliver: git rebase of $B onto $D failed before it started (preflight error); nothing was pushed"; exit 1; fi',
    ...CHANGELOG_REBASE_LINES,
    `  if _rebasing; then git rebase --abort >/dev/null 2>&1 || true; VERDICT=stranded; echo "${DELIVER_LIFT_CONFLICT_MARKER} — rebase of $B onto $D hit conflicts outside the changelog; resolve on the branch and re-run; nothing was pushed"; exit 1; fi`,
    'fi',
    // Re-derive after the rebase: it drops commits already upstream (patch-id equal), so a branch
    // that WAS ahead can come out of a rebase carrying nothing of its own.
    'A=$(git rev-list --count "$D..$B")',
    '[ "$A" -ge 1 ] || { echo "deliver: nothing to deliver — the run produced no committed change (after rebasing onto $D, $B carries no commit of its own); nothing was pushed"; exit 1; }',
    'fi',
    // (c3b) THE HISTORY SCRUB (wicked-core#1573). The untracked pass above only sees files nobody
    // committed. A Claude Code seat committed its own background-task output
    // (`tmp/claude-<uid>/<a slug of the worktree's absolute path>/…/tasks/<id>.output`) and a later
    // commit deleted it; this script pushes the run's own commits, so the home-derived name would sit
    // in the PR's HISTORY though the final tree no longer holds it.
    //
    // So before the push, every path the pushed commits ($SB..$B: the default branch after the rebase
    // above, or the PR head in a revision) add or change, against every parent, plus what a merged-in
    // older ancestor carries, is checked by `_seatscratch`: the ONE narrow class
    // (`committedScrubReason` in `deliver-exclusions.ts`): a Claude Code per-uid temp dir or a
    // home-derived path segment. Never the crew#434 ladder: committed `tmp/` source, `credentials.ts`,
    // `.env` and the like ship as committed. A path the base holds as a file, symlink or submodule at
    // exactly that spelling is the repository's own and is never removed. When nothing matches,
    // nothing is rewritten: the same commits are pushed.
    //
    // Otherwise every matched path is removed from every commit in the range and the commits are
    // re-created with commit-tree, keeping authors, committers, dates and messages (a retry finds
    // nothing left and moves nothing); a commit the scrub emptied is dropped. A SIGNED commit (a `gpgsig`
    // or `mergetag` header) the scrub would rewrite or drop refuses the push: delivery never signs
    // work with a key of its own and never pushes an unsigned copy of a signed commit, so a seat temp
    // file in a signed history needs a re-run or a cleanup by hand. Re-created commits are unsigned
    // (`--no-gpg-sign`), whatever the ambient config says. Before the branch moves, the new tip's tree must be the
    // old tip's tree with only narrow-class paths deleted, or the push is refused. `git reset` (mixed)
    // then moves the branch and leaves the worktree as it was. Every read goes to a file or a checked
    // assignment, never a process substitution, so a failed read pushes nothing. The phase output names
    // each scrubbed path; the PR body counts them by reason, never by name.
    `_seatscratch() { RN=""; local re1=${shellSingleQuote(SEAT_TEMP_DIR_ERE)} re2=${shellSingleQuote(HOME_SLUG_SEGMENT_ERE)}; if [[ $1 =~ $re1 ]]; then RN="seat-temp"; return 0; fi; if [[ $1 =~ $re2 ]]; then RN="home-derived"; return 0; fi; case "$HH" in /?*/?*) case "/$1" in *"/$HS"*|*"$HH/"*) RN="home-derived";; esac;; esac; return 0; }`,
    'HH=${HOME:-}; HH=${HH%/}; HS=${HH//\\//-}',
    'SB=$D; [ -z "$TARGET" ] || SB="origin/$TARGET"',
    // (wicked-core#2098) A revision's base may be the engine's merge of the default branch into the PR
    // head, so `$SB..$B` reaches main's own commits too. They are not the run's: the range leaves out
    // everything the default branch holds (SBX), and a path the default tip holds is the repository's,
    // like one the PR head holds. Rewriting them would drop main's ancestry and the PR would conflict again.
    'SBX=""; [ -z "$TARGET" ] || ! git rev-parse --verify -q "$D^{commit}" >/dev/null || SBX="$D"',
    'TL=$(git rev-parse --verify -q "$B^{tree}" || true)',
    'NSU=0; HFAIL="deliver: the history scrub could not read the run\'s commits; nothing was pushed"',
    'git rev-list --reverse --topo-order --parents "$B" "^$SB" ${SBX:+"^$SBX"} > "$TD/hlist" || { echo "$HFAIL"; exit 1; }',
    'git diff-tree --stdin -r -z --name-only --no-renames --no-commit-id -m --root --diff-filter=AMT < "$TD/hlist" > "$TD/hraw" || { echo "$HFAIL"; exit 1; }',
    // …and what a pushed commit INHERITS from a merged-in ancestor other than the base (a side branch
    // cut from an older commit carries that commit's files without changing them).
    'git rev-list --boundary "$B" "^$SB" ${SBX:+"^$SBX"} > "$TD/hbnd" || { echo "$HFAIL"; exit 1; }',
    'HSBC=$(git rev-parse "$SB^{commit}")',
    'while read -r HX; do case "$HX" in -*) HX=${HX#-}; [ "$HX" = "$HSBC" ] || git diff-tree -r -z --name-only --no-renames --diff-filter=AMT "$HSBC" "$HX" >> "$TD/hraw" || { echo "$HFAIL"; exit 1; };; esac; done < "$TD/hbnd"',
    'sort -z -u "$TD/hraw" > "$TD/hent.u"; : > "$TD/hstrip"; : > "$TD/hwhy"',
    'while IFS= read -r -d "" HP; do',
    '  _seatscratch "$HP"',
    '  [ -n "$RN" ] || continue',
    // The base's own file, symlink or submodule at exactly this path is the repository's.
    '  HBT=$(GIT_LITERAL_PATHSPECS=1 git ls-tree --full-tree "$SB" -- "$HP") || { echo "$HFAIL"; exit 1; }',
    '  HBT=${HBT#* }; HBT=${HBT%% *}; case "$HBT" in blob|commit) continue;; esac',
    '  if [ -n "$SBX" ]; then HDT=$(GIT_LITERAL_PATHSPECS=1 git ls-tree --full-tree "$SBX" -- "$HP") || { echo "$HFAIL"; exit 1; }; HDT=${HDT#* }; HDT=${HDT%% *}; case "$HDT" in blob|commit) continue;; esac; fi',
    '  printf "%s\\0" "$HP" >> "$TD/hstrip"; printf "%s\\n" "$RN" >> "$TD/hwhy"',
    '  echo "deliver: SCRUBBED ($RN) from the run\'s commits: $(printf "%s" "$HP" | tr "\\n\\r\\t" "???")"',
    'done < "$TD/hent.u"',
    'if [ -s "$TD/hstrip" ]; then',
    '  mkdir -p "$TD/map"',
    '  while read -r HC HPS <&3; do',
    // The rewritten parents, each once (two parents the scrub collapsed into one are one parent).
    '    HPL=""; HMV=""',
    '    for HQ in $HPS; do HNP=$HQ; [ ! -f "$TD/map/$HQ" ] || HNP=$(cat "$TD/map/$HQ"); [ "$HNP" = "$HQ" ] || HMV=1; case " $HPL " in *" $HNP "*) ;; *) HPL="${HPL:+$HPL }$HNP";; esac; done',
    '    rm -f "$TD/sidx"',
    '    GIT_INDEX_FILE="$TD/sidx" git read-tree "$HC"',
    '    GIT_INDEX_FILE="$TD/sidx" git update-index --force-remove -z --stdin < "$TD/hstrip"',
    '    HT=$(GIT_INDEX_FILE="$TD/sidx" git write-tree)',
    '    HT0=$(git rev-parse "$HC^{tree}")',
    '    if [ "$HT" = "$HT0" ] && [ -z "$HMV" ]; then continue; fi',
    '    git cat-file commit "$HC" > "$TD/hraw.c" || { echo "$HFAIL"; exit 1; }; sed -n "1,/^$/p" "$TD/hraw.c" > "$TD/hhdr"',
    '    if grep -q -E "^(gpgsig|gpgsig-sha256|mergetag) " "$TD/hhdr"; then echo "deliver: refusing to push — commit ${HC:0:12} is signed, and removing the seat temp file(s) named above from the run\'s commits would rewrite it; delivery never re-signs or drops a signed commit. Re-run the step so its commits leave the temp file out, or remove it from the branch history by hand, then approve to retry; nothing was pushed"; exit 1; fi',
    // A commit the scrub EMPTIED (one parent left, its tree, and it was not empty as the run made it)
    // is dropped; a commit that was empty as made is kept.
    '    HDROP=""',
    '    if [ -n "$HPL" ] && [ "$HPL" = "${HPL%% *}" ]; then HPT=$(git rev-parse "$HPL^{tree}"); HOPT=$(git rev-parse "${HPS%% *}^{tree}"); [ "$HT" != "$HPT" ] || [ "$HT0" = "$HOPT" ] || HDROP=1; fi',
    '    if [ -n "$HDROP" ]; then printf "%s" "$HPL" > "$TD/map/$HC"; continue; fi',
    '    git -c log.showSignature=false log -1 --format="%an%n%ae%n%ad%n%cn%n%ce%n%cd" --date=raw "$HC" > "$TD/hmeta"',
    '    { IFS= read -r HAN; IFS= read -r HAE; IFS= read -r HAD; IFS= read -r HCN; IFS= read -r HCE; IFS= read -r HCD; } < "$TD/hmeta"',
    '    sed "1,/^$/d" "$TD/hraw.c" > "$TD/msg"',
    '    HPA=""; for HQ in $HPL; do HPA="$HPA -p $HQ"; done',
    `    HNC=$(GIT_AUTHOR_NAME="$HAN" GIT_AUTHOR_EMAIL="$HAE" GIT_AUTHOR_DATE="$HAD" GIT_COMMITTER_NAME="$HCN" GIT_COMMITTER_EMAIL="$HCE" GIT_COMMITTER_DATE="$HCD" git commit-tree --no-gpg-sign "$HT" $HPA -F "$TD/msg") || { echo "$HFAIL"; exit 1; }`,
    '    printf "%s" "$HNC" > "$TD/map/$HC"',
    '  done 3< "$TD/hlist"',
    '  HOT=$(git rev-parse "$B"); HNT=$HOT; [ ! -f "$TD/map/$HOT" ] || HNT=$(cat "$TD/map/$HOT")',
    // THE INVARIANT: the delivered tree is the run's tree minus seat temp paths, and nothing else.
    '  git diff-tree -r -z --name-status --no-renames "$HOT^{tree}" "$HNT^{tree}" > "$TD/hinv" || { echo "$HFAIL"; exit 1; }',
    '  HBAD=""; while IFS= read -r -d "" HS0 && IFS= read -r -d "" HP; do _seatscratch "$HP"; { [ "$HS0" = D ] && [ -n "$RN" ]; } || HBAD=$(printf "%s %s" "$HS0" "$HP" | tr "\\n\\r\\t" "???"); done < "$TD/hinv"',
    '  [ -z "$HBAD" ] || { echo "deliver: refusing to push — the history scrub would change the delivered tree beyond removing seat temp files ($HBAD); nothing was pushed"; exit 1; }',
    '  git reset -q "$HNT"',
    '  NSU=$(tr -cd "\\000" < "$TD/hstrip" | wc -c | tr -d " ")',
    '  echo "deliver: scrubbed $NSU seat temp path(s) from the run\'s commits before the push; $B is now $HNT (was $HOT)"',
    '  A=$(git rev-list --count "$SB..$B")',
    '  [ "$A" -ge 1 ] || { echo "deliver: nothing to deliver — every commit the run made carried only seat temp files; nothing was pushed"; exit 1; }',
    '  { echo "## Removed from the run\'s commits"; echo; echo "_$NSU path(s) the run committed are a seat\'s own temp files or carry a home-derived name, and were removed from every commit pushed here (wicked-core#1573). The deliver phase output names them._"; echo;',
    '    sort "$TD/hwhy" | uniq -c | while read -r HN HW; do echo "- $HW: $HN"; done; echo; } > "$TD/scrubsec"',
    '  _splice "$TD/body" "$TD/scrubsec"',
    'fi',
    // (c4) EX-04 (wicked-core#850): a POST-HOC lift has no engine verification behind the tree it is
    // about to push — label the PR body (and the comment a revision posts) UNVERIFIED with both trees,
    // and print the machine line the daemon records the run's delivery from. The engine-driven deliver
    // unit never takes this branch: the engine's own lift re-verified its tree.
    'if [ -n "${WICKED_DELIVER_POSTHOC:-}" ]; then',
    '  TA=$(git rev-parse --verify -q "$B^{tree}" || true)',
    '  if [ "$TL" = "$TB" ]; then MOVED="the lift did not change it"; else MOVED="the lift changed it: the rebase onto $D moved the work onto newer code"; fi',
    '  if [ "$NSU" -gt 0 ]; then if [ "$TA" != "$TL" ]; then MOVED="$MOVED; the history scrub removed $NSU seat temp path(s) from it"; else MOVED="$MOVED; the history scrub removed $NSU seat temp path(s) from earlier commits only"; fi; fi',
    '  { echo; echo "---"; echo; echo "**Unverified delivery.** This pull request was delivered post-hoc (\\`POST /runs/$RUNID/deliver\\`), so no engine lift re-verified the tree it pushes. Run tree before the lift: \\`${TB:-unknown}\\`; delivered tree: \\`${TA:-unknown}\\` ($MOVED). Review it as unverified work."; } >> "$TD/body"',
    `  echo "${DELIVER_UNVERIFIED_MARKER} tree-before=\${TB:-unknown} tree-after=\${TA:-unknown}"`,
    'fi',
    // (d) Push. Any push failure happens AFTER the work was committed and its branch was proven
    // ahead, whether the remote branch moved, auth returned 403, the transport is down, or a hook
    // rejected it. It is a REFUSAL BY THE REMOTE, not a lift collision (N4): the lift already came
    // out clean. Preserve git's own output, leave the recovery sentinel, and print
    // DELIVER_PUSH_REJECTED_MARKER last — never the LIFT-CONFLICT marker — so the engine takes its
    // deterministic deliver-refusal arm and parks the run at a gate; nothing pushes again until a
    // human approves the retry.
    // A revision pushes the run branch ONTO the PR's head branch (`$B:refs/heads/$TARGET`) — the
    // PR gains exactly the run's commits; a rejection there is the same recoverable strand.
    // (crew#720) Azure DevOps pushes to the validated canonical URL with the scoped header.
    // (crew#940) A pinned github.com delivery pushes to its canonical URL the same way, and both
    // re-fetch the pushed ref into origin's tracking ref (a push to a URL updates none) so the
    // done checks below read the remote.
    // (crew#2115) BEFORE A CREDENTIALED PUSH. The commit to push is fixed here, once, by its full ref name (a tag of
    // the same name must not stand in for the run branch), and the push below sends exactly it. The remote's tip for
    // the destination is asked of the remote itself (no stale tracking ref; empty if it cannot be read, which only
    // widens what is checked).
    //
    // GIT LFS. The credential never reaches git-lfs (which uploads LFS objects from git's pre-push hook), so a push of an
    // LFS path could carry its pointer without the object. Checked after every step that changes the commits (staging, the
    // commit and its hooks, the rebase), over exactly the commits the push sends (those not on the base nor on the
    // remote's tip): every path each one adds or changes, all of a root commit's (`--root`: an unrelated history merged
    // in), and for a merge what it adds beyond all its parents (`-c`). `git check-attr` reads every attribute source git
    // honours (any .gitattributes, tracked, untracked or ignored; info/attributes; core.attributesFile; the system file;
    // macros). (crew#2120) Each pushed commit's paths are also read against that commit's own .gitattributes (its tree in
    // a scratch index, `check-attr --cached`; works on the git floor, unlike `--source`, 2.40), so a rule one commit added
    // and a later one removed still counts for the paths it covered. Paths are C-quoted one per line both ways (a newline
    // in a name cannot split a record), and a value is one word, so `: filter: lfs` ends exactly the LFS lines. A git
    // failure refuses (fail closed). The work stays committed on $B, as when the remote refuses; a plain `git push` from
    // the worktree runs git-lfs. A plain `origin` delivery pushes through git, and git-lfs, as before. The check is for
    // pointers git-lfs made by accident; a seat can always commit pointer-shaped text with no rule, so it is not a
    // boundary against the seat (an `info/attributes` override, `attr.tree` or a replace ref can blind it the same way).
    //
    // THE REPOSITORY'S PRE-PUSH HOOK. The credentialed git runs with hooks off (`_netrun`), so the worktree's own
    // pre-push hook (a secret scanner, a test gate) runs here instead, as git would run it: the hook git resolves
    // (core.hooksPath included), `origin <url>` as its arguments, the update on stdin (none when the remote already has
    // the commit), from the worktree's top with GIT_DIR set. It runs from this shell, so no credential reaches it: GHT
    // and ADOHDR are unexported, GH_TOKEN and the forge tokens were unset above, and none of the network git's `-c`
    // options or GIT_CONFIG_* reach it (GIT_CONFIG_PARAMETERS is only the fsmonitor pin). No prompt; git-lfs's part is
    // skipped (GIT_LFS_SKIP_PUSH), as the check above found no LFS path. A hook that fails, or moves $B, refuses the
    // push: the work stays committed on $B, as when the remote refuses.
    // Composed only where a credentialed arm can be taken (an Azure DevOps or GitLab origin, or a github.com origin that
    // a pinned token can make one); every other script is as before.
    ...(ado === null && glHost === '' && ghRepo === ''
      ? []
      : [
        'if [ -n "$NETGIT" ]; then',
        // Every refusal here comes after the commit: the work stays on $B, the sentinel keeps the worktree, the marker parks it.
        `  _unpushed() { : > "$S"; VERDICT=rejected; echo "deliver: $1; the work is committed on $B and nothing was pushed. $2; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1; }`,
        '  PSHA=$(git rev-parse --verify "refs/heads/$B^{commit}")',
        '  PPR=$(_gnet ls-remote "$NETGIT" "refs/heads/${TARGET:-$B}" | awk -v r="refs/heads/${TARGET:-$B}" \'$2 == r { print $1 }\') || PPR=\'\'',
        '  if [ -n "$TARGET" ]; then LB="origin/$TARGET"; else LB="$D"; fi',
        '  PX=\'\'; if [ -n "$PPR" ] && git cat-file -e "$PPR^{commit}" 2>/dev/null; then PX="$PPR"; fi',
        `  LFSP=$( { git rev-list "$PSHA" --not "$LB" $PX > "$TD/lfsc" && git diff-tree --stdin --root --no-commit-id -r -c --name-only --no-renames --diff-filter=d < "$TD/lfsc" | git check-attr --stdin filter && while read -r LC <&3; do GIT_INDEX_FILE="$TD/lfsi" git read-tree "$LC" && git diff-tree --root --no-commit-id -r -c --name-only --no-renames --diff-filter=d "$LC" | GIT_INDEX_FILE="$TD/lfsi" git check-attr --cached --stdin filter || exit 1; done 3< "$TD/lfsc"; } | awk '/: filter: lfs$/ && q == "" { q = substr($0, 1, length($0) - 13) } END { print q }') || _unpushed "could not read which paths of this delivery Git LFS tracks (git check-attr, above)" "Approve to retry the deliver phase"`,
        '  [ -z "$LFSP" ] || _unpushed "this delivery changes $LFSP, which Git LFS tracks (filter=lfs). A delivery with a credential does not hand it to git-lfs, so the push could carry LFS pointers without their objects" "Push $B and its LFS objects yourself (git push runs git-lfs), or take the LFS change out of $B and approve to retry the deliver phase"',
        '  PPH=$(git rev-parse --path-format=absolute --git-path hooks/pre-push) || _unpushed "could not resolve the repository\'s pre-push hook (above)" "Fix core.hooksPath, then approve to retry the deliver phase"',
        '  if [ -f "$PPH" ] && [ -x "$PPH" ]; then',
        `    PPIN=/dev/null; if [ "$PSHA" != "$PPR" ]; then printf '%s\\n' "refs/heads/$B $PSHA refs/heads/\${TARGET:-$B} \${PPR:-\${PSHA//?/0}}" > "$TD/prepush"; PPIN="$TD/prepush"; fi`,
        `    ( cd "$(git rev-parse --show-toplevel)" && GIT_DIR=$(git rev-parse --absolute-git-dir) && unset GH_TOKEN GIT_CONFIG_COUNT GIT_ASKPASS SSH_ASKPASS && export GIT_DIR GIT_CONFIG_PARAMETERS="${FSMONITOR_OFF_PARAMETER}" GIT_TERMINAL_PROMPT=0 GIT_LFS_SKIP_PUSH=1 && "$PPH" origin "$NETGIT" < "$PPIN" ) && [ "$(git rev-parse --verify -q "refs/heads/$B^{commit}" || true)" = "$PSHA" ] || _unpushed "the repository's pre-push hook refused the push of $B, or moved it (its output is above)" "Fix what the hook reports, then approve to retry the deliver phase"`,
        '  fi',
        'fi',
        ]),
    '_push() { if [ -n "$NETGIT" ]; then _gnet push "$NETGIT" "$PSHA:refs/heads/${TARGET:-$B}" && _gnet fetch -q "$NETGIT" "+refs/heads/${TARGET:-$B}:refs/remotes/origin/${TARGET:-$B}"; elif [ -n "$TARGET" ]; then git push origin "$B:refs/heads/$TARGET"; else git push -u origin "$B"; fi; }',
    // (crew#739) The branch-pushed fact is said in the script's own words, so a later failure (a gh
    // error on `gh pr create`) still records that the branch reached the remote.
    'if PUSHOUT=$(_push 2>&1); then echo "$PUSHOUT"; echo "deliver: pushed $B to origin"; else',
    '  echo "$PUSHOUT"',
    '  case "$PUSHOUT" in',
    `    *non-fast-forward*|*"fetch first"*|*"[rejected]"*|*"Updates were rejected"*) : > "$S"; VERDICT=rejected; echo "deliver: the remote refused the push of $B because its branch moved (non-fast-forward); the work is committed on $B and nothing was pushed — approve to retry the deliver phase; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1;;`,
    // studio#403: the REASON is the remote's own lines (`remote:` hook / auth text, git's `error:` /
    // `fatal:` / ` ! [remote rejected]`), the verdict-shaped ones first when there are any (a hook's
    // progress chatter would otherwise fill the cap), joined and capped at 320 bytes, so a hook
    // message is never cut out by a fixed window; the window is only the fallback for output that
    // carries none of them. The REASON closes the line, just before the marker: the engine keeps
    // only the TAIL of the output as the unit's denial (and the gate's text), so whatever leads
    // the line is what gets cut. Git's generic `error: failed to push some refs` adds nothing. Every grep is `|| true`: the script runs `set -euo pipefail`, and a
    // filter that matches nothing must not end it before the refusal line is printed. A
    // credential in a URL is stripped from the WHOLE output first, before any cut (codex on #904: a
    // cap landing inside `user:token@` would leave a fragment the redaction no longer matches). The push identity rides inside the action
    // clause (what Approve does, and as whom).
    `    *) : > "$S"; VERDICT=rejected; PUSHR=$(printf '%s' "$PUSHOUT" | sed -E 's#://[^/@ ]+@#://#g' || true); PUSHL=$(printf '%s\\n' "$PUSHR" | grep -E '^(remote: *[^ ]|error: |fatal: | ! )' | grep -v -E '^error: failed to push some refs' || true); PUSHV=$(printf '%s\\n' "$PUSHL" | grep -i -E 'error|denied|declined|reject|refus|violat|forbidden|required|not allowed|permission|authenticat|[0-9]{3}' || true); PUSHERR=$(printf '%s\\n' "\${PUSHV:-$PUSHL}" | head -c 320 | tr '\\n' ' ' | sed -E 's/ +$//' || true); [ -n "$PUSHERR" ] || { PUSHERR="\${PUSHR:0:96} ... \${PUSHR: -128}"; PUSHERR=\${PUSHERR//$'\\n'/ }; }; echo "deliver: the remote refused the push of $B after commit — nothing was pushed and the work is committed on $B; fix the remote condition, then approve to retry the deliver phase (it re-pushes $B to origin as \${L:-an unknown login}). The remote said: $PUSHERR; ${DELIVER_PUSH_REJECTED_MARKER}"; exit 1;;`,
    '  esac',
    'fi',
    // (e) Open the PR with gh's OUTPUT and EXIT STATUS captured separately (crew#317). The old
    // `| tail -1` threw away everything gh said but one line and made the phase's verdict a
    // property of a shell option; a gh failure now fails the phase carrying gh's own message.
    // Title and body are the composed text (c1-text) — never `--fill` (crew#524).
    // REVISION (DES-L9): no PR is opened — the one that exists gained the commits. Done is
    // re-derived from the REMOTE: origin/$TARGET must now be exactly $B. The PR's state is read
    // and disclosed (a PR merged or closed in the window is a warning, not a failure — the commits
    // landed, and a refusal here would loop "nothing to deliver" on the retry). The run record then
    // rides `gh pr comment` (the body the PR-create path would have used); a comment failure is
    // printed, not fatal — the commit message carries the same record.
    'if [ -n "$TARGET" ]; then',
    '  _gnet fetch -q "${NETGIT:-origin}" "+refs/heads/$TARGET:refs/remotes/origin/$TARGET"',
    '  RT=$(git rev-parse "origin/$TARGET"); LT=$(git rev-parse "$B")',
    '  [ "$RT" = "$LT" ] || { echo "deliver: origin/$TARGET is at ${RT:0:10} after the push, not at $B (${LT:0:10}) — refusing to report a delivery the remote does not show"; exit 1; }',
    // (crew#2011 C2) A GitLab revision reads the merge request's state and notes the run record on it through glab.
    glHost !== ''
      ? '  ST=$(_glab "$GLAPI/merge_requests/$PRNUM" 2>/dev/null | _gljs state 2>/dev/null || true)'
      : '  if [ -n "$ADOGIT" ]; then ST=$(WICKED_ADO_AUTH="$ADOHDR" "$ADONODE" "$TD/ado.mjs" state "$ADOAPI" "$PRNUM" 2>/dev/null || true); else ST=$(_gh pr view "$PRNUM" ${GHREPO:+--repo "github.com/$GHREPO"} --json state -q .state 2>/dev/null || true); fi',
    '  if [ "$ST" = "OPEN" ]; then echo "deliver: pull request #$PRNUM is OPEN and its branch $TARGET is at $B"; else echo "deliver: warning — pull request #$PRNUM reads ${ST:-unknown} (not OPEN) after the push; the commits landed on origin/$TARGET"; fi',
    glHost !== ''
      ? '  if COUT=$({ _gljs note "$TD/body" > "$TD/note.json" && _glab -X POST "$GLAPI/merge_requests/$PRNUM/notes" --input "$TD/note.json" >/dev/null; } 2>&1); then echo "deliver: run record noted on merge request !$PRNUM"; else echo "$COUT"; echo "deliver: could not note the run record on merge request !$PRNUM — the commits landed; the record is in the commit message"; fi'
      : '  if COUT=$(if [ -n "$ADOGIT" ]; then WICKED_ADO_AUTH="$ADOHDR" "$ADONODE" "$TD/ado.mjs" comment "$ADOAPI" "$PRNUM" "$TD/body"; else _gh pr comment "$PRNUM" ${GHREPO:+--repo "github.com/$GHREPO"} --body-file "$TD/body"; fi 2>&1); then echo "deliver: run record commented on pull request #$PRNUM"; else echo "$COUT"; echo "deliver: could not comment on pull request #$PRNUM — the commits landed; the record is in the commit message"; fi',
    '  URL="$PRURL"',
    'else',
    // (e2) A NON-GITHUB ORIGIN DELIVERS THE BRANCH (F2). `gh pr create` failing used to be
    // `exit 1` with no fallback and no push-only mode, so on a local, SSH, GitLab, ADO or Gitea
    // origin the phase PUSHED THE BRANCH — step (d), above, already happened — and then died on
    // "none of the git remotes configured for this repository point to a known GitHub host".
    // Approving the retry re-ran the identical refusal; rejecting cancelled the run. The run could
    // never reach a terminal state while the one irreversible side effect was already done.
    //
    // gh is the AUTHORITY on whether a remote is a GitHub remote — it resolves the remotes itself
    // and that refusal IS its verdict — so the push-only success path opens on that message and on
    // nothing else. The pattern requires BOTH halves of the diagnostic, in order, rather than one
    // fragment (codex review of this PR, MEDIUM), while skipping the leading "none of the" and the
    // point/points verb so a gh wording tweak cannot silently re-open the F2 hole. Every other gh failure (auth, validation, rate limit, a gh that is not
    // installed) stays exactly as loud as it was, which is what keeps a GitHub Enterprise Server
    // origin — where gh succeeds — on the pull-request path. No forge integration is invented
    // here: the pushed branch IS the delivery, and the phase says so and says where to take it.
    //
    // Done is still RE-DERIVED before the claim: the remote ref must be ahead of the base. And
    // nothing may read a pull request out of this output — there is no URL in it, so `prUrlFrom`
    // answers null and the run's `delivery` never reads `delivered`.
    // (crew#720) AZURE DEVOPS: the pull request through the REST API (`…/pullrequests`), the header
    // handed one-shot to that one child. An existing ACTIVE PR for exactly this source and target
    // branch is adopted (a retry after the push landed). Done is re-derived as on GitHub: a PR URL
    // AND the remote branch (re-fetched from the canonical URL) ahead of the base.
    ...(glHost === '' ? [] : ['  if [ -n "$GLHOST" ]; then', ...GITLAB_MR_LINES, '  else']),
    '  if [ -n "$ADOGIT" ]; then',
    `  printf '%s\\n' "$TITLE" > "$TD/title"`,
    '  if ! OUT=$(WICKED_ADO_AUTH="$ADOHDR" "$ADONODE" "$TD/ado.mjs" pr "$ADOAPI" "$ADOWEB" "$B" "$DEF" "$TD/title" "$TD/body" "$ADOWI"); then echo "deliver: the Azure DevOps pull request for $B was not opened (above) — the branch is pushed; approve to retry the deliver phase (it re-pushes $B and opens or adopts the pull request)"; exit 1; fi',
    '  echo "$OUT"',
    '  case "$OUT" in "deliver: ADO-PR-EXISTS "*) EXISTING=1;; esac',
    "  URL=$(printf '%s\\n' \"$OUT\" | grep -Eo 'https://[^[:space:]]+/pullrequest/[0-9]+' | tail -1 || true)",
    '  [ -n "$URL" ] || { echo "deliver: Azure DevOps answered without a pull request URL for $B — refusing to report a delivery nothing can be pointed at"; exit 1; }',
    '  P=$(git rev-list --count "$D..origin/$B")',
    '  [ "$P" -ge 1 ] || { echo "deliver: $B is not ahead of $D on the remote after the push — refusing to report a delivery with no commits"; exit 1; }',
    '  if [ -n "${EXISTING:-}" ]; then echo "deliver: pull request $URL already exists for $B (an earlier attempt of this run opened it); the push updated it with $P commit(s) on top of $D — recorded as this run\'s delivery"; fi',
    '  else',
    '  if ! OUT=$(_gh pr create ${GHREPO:+--repo "$GHREPO"} --head "$B" --title "$TITLE" --body-file "$TD/body" 2>&1); then',
    '    echo "$OUT"',
    '    case "$OUT" in',
    '      *"git remotes configured for this repository"*"known GitHub host"*)',
    // (crew#2011) Never on a host the operator declared a GitHub host: that is a gh that cannot reach it, not push-only.
    ...(fHost === '' ? [] : ['        echo "deliver: gh does not resolve $FHOST, declared a GitHub host in forgeHosts, so no pull request was opened for $B (the branch is pushed). Sign gh in to it (gh auth login --hostname $FHOST), then approve to retry the deliver phase"; exit 1']),
    '        P=$(git rev-list --count "$D..origin/$B")',
    '        [ "$P" -ge 1 ] || { echo "deliver: $B is not ahead of $D on the remote after the push — refusing to report a delivery with no commits"; exit 1; }',
    // The PUSH url, with any `user[:password]@` userinfo stripped before it reaches the transcript
    // (codex review of N1: a push URL can carry a deploy token).
    '        R=$(git remote get-url --push origin | sed -E "s#^([A-Za-z][A-Za-z0-9+.-]*://)[^@/]*@#\\1#")',
    '        echo "deliver: pushed $B to origin ($R) with $P commit(s) on top of $D, and no pull request was opened because that remote is not a GitHub host gh can resolve. The branch IS the delivery — open the pull/merge request for $B on your forge; merge stays human.";',
    // N1: the machine line the daemon records the push-only delivery from — LAST, one line.
    `        VERDICT=pushed; echo "${DELIVER_PUSHED_NO_PR_MARKER} $B $R";`,
    '        exit 0;;',
    // (e3) THIS RUN'S PR ALREADY EXISTS (crew#885). A rework re-runs the chain, so deliver runs
    // again for the same `wicked/<run>` branch: the push above just updated the PR an earlier
    // attempt opened, and gh refuses a second one ("a pull request for branch \"B\" into branch
    // \"main\" already exists: <url>"). That is the delivery, not a failure: only gh's diagnostic
    // naming THIS branch qualifies (a PR some other branch holds never does), the URL is gh's own,
    // and done is re-derived below exactly as on the create path (URL + remote ahead of base). The
    // new attempt's run record rewrites the PR's description (e2e-1105 F4c; a comment only when it
    // cannot), and the PR's text is read back for the rules deferred to delivery.
    `      *"for branch \\"$B\\""*"already exists"*) EXISTING=1;;`,
    '      *) echo "deliver: gh pr create failed for $B — no PR was opened"; exit 1;;',
    '    esac',
    '  fi',
    '  if [ -z "${EXISTING:-}" ]; then echo "$OUT"; fi',
    // (f) DONE IS RE-DERIVED, NOT ASSERTED — twice, from two independent facts, before the phase
    // is allowed to report a delivery:
    //   1. gh actually produced a PR URL (an exit code alone is a claim, not evidence);
    //   2. the ref ON THE REMOTE is ahead of origin's default branch by at least one commit.
    "  URL=$(printf '%s\\n' \"$OUT\" | grep -Eo 'https://[^[:space:]]+/pull/[0-9]+' | tail -1 || true)",
    '  [ -n "$URL" ] || { echo "deliver: gh pr create exited 0 but produced no PR URL for $B — refusing to report a delivery nothing can be pointed at"; exit 1; }',
    // (wicked-core SWAP 6) The engine checks the steering rules deferred to delivery against the
    // pull request text: handed back once gh has opened the PR with exactly this title and body. A
    // PR this run already had hands back ITS text as GitHub holds it (below); a revision's comment, a
    // push-only or Azure DevOps delivery hand back nothing, so the engine holds those rules for a
    // person rather than judge text that is not the PR's description.
    '  if [ -z "${EXISTING:-}" ] && [ -n "${WICKED_DELIVER_TEXT_OUT:-}" ]; then { printf \'%s\\n\\n\' "$TITLE"; cat "$TD/body"; } > "$WICKED_DELIVER_TEXT_OUT" 2>/dev/null || true; fi',
    '  P=$(git rev-list --count "$D..origin/$B")',
    '  [ "$P" -ge 1 ] || { echo "deliver: $B is not ahead of $D on the remote after the push — refusing to report a delivery with no commits"; exit 1; }',
    '  if [ -n "${EXISTING:-}" ]; then',
    '    echo "deliver: pull request $URL already exists for $B (an earlier attempt of this run opened it); the push updated it with $P commit(s) on top of $D — recorded as this run\'s delivery"',
    // (e2e-1105 F4c) The PR this run opened carries the run record as its description, so a re-run
    // rewrites it from THIS attempt's run record: a correction the person gave at the deliver gate (a
    // closing line) reaches the PR, and the description never goes stale behind the gate that judges
    // it. The launch-time fallback never replaces it (it knows no later correction), and when the
    // rewrite fails the record rides a comment, as it did before.
    '    EDITED=no',
    '    if [ -z "$FROMRUN" ]; then echo "deliver: the PR text is the launch-time fallback, not the run record — the description of $URL is left as it is"',
    '    elif EOUT=$(_gh pr edit "$URL" --title "$TITLE" --body-file "$TD/body" 2>&1); then EDITED=yes; echo "deliver: description of $URL rewritten from the run record"',
    '    else echo "$EOUT"; echo "deliver: could not rewrite the description of $URL — it keeps its earlier text, and the rules deferred to delivery are judged on that text (correct it on GitHub, then re-check the rules)"; fi',
    '    if [ "$EDITED" = no ]; then',
    '      if COUT=$(_gh pr comment "$URL" --body-file "$TD/body" 2>&1); then echo "deliver: run record commented on $URL"; else echo "$COUT"; echo "deliver: could not comment on $URL — the commits landed; the record is in the commit message"; fi',
    '    fi',
    // ...and hands the engine the PR's text AS GITHUB HOLDS IT now (title, blank line, body), so the
    // rules deferred to delivery are judged on what the PR says. Unreadable: nothing is handed back
    // and the engine holds those rules for a person (re-check, or skip with a reason).
    '    if [ -n "${WICKED_DELIVER_TEXT_OUT:-}" ]; then',
    '      if _gh pr view "$URL" --json title,body -q \'.title + "\\n\\n" + (.body // "")\' > "$TD/prtext" 2>/dev/null && [ -s "$TD/prtext" ]; then cp "$TD/prtext" "$WICKED_DELIVER_TEXT_OUT" 2>/dev/null || true; else echo "deliver: could not read back the text of $URL — the steering rules deferred to delivery are held for you"; fi',
    '    fi',
    '  fi',
    '  fi',
    ...(glHost === '' ? [] : ['  fi']),
    'fi',
    // (crew#1623) A PR a required check keeps from merging is not a delivery. On a GitHub PR the phase
    // now waits for the required checks' conclusion (the base branch's rulesets / protection, through
    // the same token the push used): red -> `checks_failed` (a power run sends it back to Build),
    // pending past the timeout or unreadable -> `checks_unknown`; both exit 1 with the PR's URL in the
    // last line, so the run parks at the deliver-refusal gate and only all-green is done. Azure DevOps
    // has no gh to read with and is not watched.
    // (crew#2011 C2) Nor is GitLab (its pipelines are not read).
    glHost === '' ? 'if [ -z "$ADOGIT" ]; then' : 'if [ -z "$ADOGIT" ] && [ -z "$GLHOST" ]; then',
    '  CHKNODE=$(command -v node || true); [ -n "$CHKNODE" ] || CHKNODE=' + shellSingleQuote(process.execPath),
    '  [ -x "$CHKNODE" ] || { VERDICT=checks_unknown; echo "deliver: no node binary to read the pull request\'s checks"; echo "' + DELIVER_PR_CHECKS_UNKNOWN_MARKER + ' — $URL: the checks could not be read; approve to re-check"; exit 1; }',
    "  cat > \"$TD/checks.cjs\" <<'WICKED_CREW_CHECKS_HELPER_EOF'",
    ...prChecksJs().split('\n'),
    'WICKED_CREW_CHECKS_HELPER_EOF',
    '  echo "deliver: watching the required checks of $URL (up to ${' + DELIVER_CHECKS_TIMEOUT_ENV + ':-' + DELIVER_CHECKS_TIMEOUT_DEFAULT_SECS + '}s)"',
    '  CHKRC=0; CHKOUT=$(if [ -n "${GHT:-}" ]; then GH_TOKEN="$GHT" GH_HOST=github.com "$CHKNODE" "$TD/checks.cjs" "$URL" "${' + DELIVER_CHECKS_TIMEOUT_ENV + ':-' + DELIVER_CHECKS_TIMEOUT_DEFAULT_SECS + '}" "${' + DELIVER_CHECKS_POLL_ENV + ':-20}"; else "$CHKNODE" "$TD/checks.cjs" "$URL" "${' + DELIVER_CHECKS_TIMEOUT_ENV + ':-' + DELIVER_CHECKS_TIMEOUT_DEFAULT_SECS + '}" "${' + DELIVER_CHECKS_POLL_ENV + ':-20}"; fi) || CHKRC=$?',
    '  echo "$CHKOUT"',
    '  case "$CHKRC" in',
    '    0) ;;',
    '    3) VERDICT=checks_failed; echo "' + DELIVER_PR_CHECKS_FAILING_MARKER + ' — $URL: $(printf \'%s\\n\' "$CHKOUT" | grep \'^deliver: failing required check\' | tail -1 | sed \'s/^deliver: //\' | head -c 240); fix them on the run branch, or approve to re-check"; exit 1;;',
    '    *) VERDICT=checks_unknown; echo "' + DELIVER_PR_CHECKS_UNKNOWN_MARKER + ' — $URL: $(printf \'%s\\n\' "$CHKOUT" | tail -1 | sed \'s/^deliver: //\' | head -c 240); the PR is open and its checks have no conclusion; approve to re-check"; exit 1;;',
    '  esac',
    'fi',
    'VERDICT=pr',
    'echo "$URL"',
  ].join('\n');
}

/**
 * The deliver phase definition — the PhaseDef JSON shape core accepts, fully spelled out so the
 * composed def round-trips through `registerWorkflow` (core's serde) and crew's own `WorkflowDef`
 * type without casts. `gate: 'auto'` + `executes_code: false`: the phase is deterministic tooling,
 * not governed agent work — its failure surface is the exit code + output, which core reports as
 * a failed unit.
 *
 * ## Why `verified_evidence: true` AND `validator_pin: EVIDENCE_FLOOR_PIN` (crew#317, core#414)
 *
 * The phase that touches the remote was the one phase nothing re-derived. The engine's phase model
 * DOES let a Tool-executor phase carry a deterministic floor: the flag says the phase's evidence is
 * re-verified, the pin says by what.
 *
 *  - a pin is a CONTENT ADDRESS into core's validator vault, and `attach_pinned_validators` is
 *    fail-closed on one that does not resolve — it BAILS the run at plan time. Authoring and
 *    approving a validator is `wicked-core provision-validator` + `approve-validator`, neither of
 *    which is exposed through the napi surface crew drives, so a pin crew INVENTED would fail
 *    every run on a machine nobody seeded by hand;
 *  - the built-in evidence floor is different: `pre_distribute` seeds it on the plan path so it
 *    ALWAYS resolves — it is the same pin core's own `feature/test`, `bug/verify` and
 *    `migration/verify` carry;
 *  - and since wicked-core#414 (codex review) the engine no longer arms a flagged phase that names
 *    no pin — registration judges the def AS AUTHORED and REFUSES it ("verified_evidence declared
 *    but nothing pinned: deliver-pr"). A `null` pin here would refuse every deliver-composed run.
 *
 * The floor then re-runs against the run's worktree at the gate, INDEPENDENTLY of anything this
 * script printed, and denies the phase when the run left no change. Layer 2 (the agent judge)
 * stays out of it: core hands the Tool path `agent_verdict: None`, so a tool phase's floor is
 * deterministic and costs no LLM call. The PR-URL and branch-ahead assertions stay in the script
 * because no vaulted floor can see the remote.
 */
export function deliverPrPhase(
  dependsOn: string[] = [],
  intent?: string,
  opts: DeliverScriptOptions = {},
): PhaseDef {
  return {
    id: DELIVER_PHASE_ID,
    kind: 'build',
    executor: { type: 'tool', cmd: ['bash', '-lc', deliverPrScript(intent, opts)] },
    // DES-L9: the deliver GATE card text — what the push will do and under which identity, with
    // the pin source named (F9). The engine folds `instructions` onto the unit description after
    // ` ||| ` (core `plan_from_def`), and `advance_or_pause` prints the description on the gate.
    instructions: deliverGateInstructions(opts),
    gate_type: null,
    gate: 'auto',
    executes_code: false,
    verified_evidence: true,
    required_deliverables: [],
    depends_on: dependsOn,
    role: 'neutral',
    skill_ref: null,
    allowed_skills: [],
    validator_pin: EVIDENCE_FLOOR_PIN,
  };
}

/**
 * What the deliver gate card says (DES-L9 §4): the push target — onto the revised PR's branch, or a
 * new PR — and the push identity with its pin source: `GH_ACCOUNT` pinned by an exported `GH_TOKEN`
 * (then `gh api user` IS the token's login and the script refuses on a difference), `GH_ACCOUNT`
 * from the gh keyring (the login can flip between this check and the push — export `GH_TOKEN` to
 * pin it), or unset (pushes as whatever login gh holds). Never the token, never a live probe.
 */
/**
 * How a `git remote get-url origin` value reads for the deliver gate card (F2).
 *
 *  - `'none'`    — no `origin` remote at all (`''`), or nothing could be read (`null`/absent). The
 *                  two are told apart by the caller: `''` means READ AND ABSENT, and only that one
 *                  licenses a claim about it.
 *  - `'local'`   — a filesystem path or `file://` URL: a bare clone, a fixture, a sibling checkout.
 *                  `gh` cannot open a pull request against it and never will.
 *  - `'github'`  — `github.com` (or a subdomain of it).
 *  - `'other'`   — some other host. Deliberately NOT called "not GitHub": a GitHub Enterprise
 *                  Server install is an arbitrary hostname, and gh — which resolves the remote
 *                  itself — is the only authority on whether it can open a pull request there.
 */
export type DeliverOriginKind = 'none' | 'local' | 'github' | 'other';

/** The host of a git remote URL — `https://`/`ssh://` URLs and the scp-like `git@host:owner/repo`
 *  spelling — or `null` when the value names no host (a path). */
export function originRemoteHost(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed === '') return null;
  // Any `scheme://…` is decided HERE, authority or not: `file:///p` has an empty authority and
  // names no host, and so does any other schemed URL written without one.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed);
  if (scheme !== null) {
    if (scheme[1]!.toLowerCase() === 'file') return null;
    const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/.exec(trimmed);
    return authority !== null ? authority[1]!.toLowerCase() : null;
  }
  // A Windows drive is a PATH, excluded by shape rather than by "a host is at least two letters"
  // — which also rejected the single-letter host `h:path` (codex review of this PR, LOW).
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  // scp-like: `[user@]host:path`. The path may be ABSOLUTE (`git@example.com:/srv/git/repo.git`
  // is valid scp syntax) — an earlier `(?!\/)` guard rejected exactly that and called a real
  // remote a local path (codex review, LOW).
  const scp = /^(?:[^@/\\]+@)?([A-Za-z0-9._-]+):/.exec(trimmed);
  return scp !== null ? scp[1]!.toLowerCase() : null;
}

/** {@link DeliverOriginKind} for an origin URL read at compose time. */
export function classifyDeliverOrigin(url: string | null | undefined): DeliverOriginKind {
  if (url === null || url === undefined || url.trim() === '') return 'none';
  const host = originRemoteHost(url);
  if (host === null) return 'local';
  return host === 'github.com' || host.endsWith('.github.com') ? 'github' : 'other';
}

/**
 * The gate card's first sentence for a NEW-PR delivery — what will ACTUALLY happen (F2).
 *
 * It used to promise "pushes its branch → opens a pull request" unconditionally. On a local, SSH,
 * GitLab, ADO or Gitea origin that was a false promise twice over: the phase pushed the branch and
 * then died on `gh pr create`, so the operator consented to a pull request that could not exist and
 * got an irreversible push plus a run that could not reach a terminal state. The push-only success
 * path in the script fixes the outcome; this fixes the consent.
 *
 * `null`/absent origin ⇒ the generic sentence, unchanged: "could not read it" is not a licence to
 * claim anything about it either way.
 */
/** The hosts a GitHub repository is pushed to: the web host and the ssh-over-443 endpoint. */
const GITHUB_PUSH_HOSTS = new Set(['github.com', 'ssh.github.com']);

/**
 * `owner/repo` of a github.com origin URL — `https://[user[:token]@]github.com/owner/repo(.git)`,
 * `ssh://git@github.com/owner/repo`, `git@github.com:owner/repo.git` — or `null` when the value is
 * not a github.com URL with exactly an owner/name path. Credentials never survive: only the path is
 * read (R1, ship-prove-3).
 */
export function githubRepoOf(url: string | null | undefined): string | null {
  if (classifyDeliverOrigin(url) !== 'github') return null;
  // Only the two hosts a repository is pushed to (`ssh.github.com` is GitHub's ssh-over-443
  // endpoint). Another `*.github.com` (gist, api) names no repository `--repo` could open on —
  // the card keeps its generic sentence and gh resolves the remote itself. The script's drift
  // check accepts exactly these two hosts too (Copilot on crew#736).
  if (!GITHUB_PUSH_HOSTS.has(originRemoteHost((url ?? '').trim()) ?? '')) return null;
  return ownerRepoPath(url);
}

/** (crew#2032) Why a delivery to `host` refuses while the declared forge hosts are unknown: one wording for the
 *  script, the card and the revision read. */
export function unknownForgeHostsReason(host: string): string {
  return `settings unreadable, declared hosts unknown: origin is on ${host}, which is not a built-in forge host, and the daemon could not establish its declared forge hosts (settings.json could not be read or parsed, or its forgeHosts value is invalid), so whether ${host} is a declared forge cannot be told`;
}

/** (crew#2011) `owner/repo` of an origin on the declared GitHub Enterprise host `host` (a `forgeHosts` entry), read
 *  exactly as {@link githubRepoOf} reads a github.com one; `null` when the origin is on another host or its path is not
 *  exactly an owner and a name. */
export function githubRepoOn(url: string | null | undefined, host: string): string | null {
  if (originRemoteHost((url ?? '').trim()) !== host.toLowerCase()) return null;
  return ownerRepoPath(url);
}

/** (crew#2011 C2) The full project path (`group/subgroup/project`, two or more segments) of an origin on the GitLab host
 *  `host`, or `null`: another host, or a path that is not one. Each segment is `[A-Za-z0-9._-]+` (safe in a
 *  single-quoted shell literal and one URL-encoded API id); `.git` is dropped; credentials never survive. */
export function gitlabProjectOn(url: string | null | undefined, host: string): string | null {
  const trimmed = (url ?? '').trim();
  if (originRemoteHost(trimmed) !== host.toLowerCase()) return null;
  const schemed = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?[^/]+\/(.*)$/.exec(trimmed);
  const scp = schemed === null ? /^(?:[^@/\\]+@)?[A-Za-z0-9._-]+:(.*)$/.exec(trimmed) : null;
  const path = (schemed ?? scp)?.[1] ?? null;
  if (path === null) return null;
  const segs = path.replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').split('/');
  return segs.length >= 2 && segs.every((x) => /^[A-Za-z0-9._-]+$/.test(x) && x !== '.' && x !== '..') ? segs.join('/') : null;
}

/** The `owner/name` path of a schemed or scp-like remote URL (credentials never survive: only the path is read). */
function ownerRepoPath(url: string | null | undefined): string | null {
  const trimmed = (url ?? '').trim();
  const schemed = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?[^/]+\/(.*)$/.exec(trimmed);
  const scp = schemed === null ? /^(?:[^@/\\]+@)?[A-Za-z0-9._-]+:(.*)$/.exec(trimmed) : null;
  const path = (schemed ?? scp)?.[1] ?? null;
  if (path === null) return null;
  const segs = path.replace(/[?#].*$/, '').split('/').filter((x) => x !== '');
  if (segs.length !== 2) return null;
  const owner = segs[0]!;
  const name = segs[1]!.replace(/\.git$/i, '');
  const part = /^[A-Za-z0-9._-]+$/;
  return part.test(owner) && part.test(name) && name !== '' ? `${owner}/${name}` : null;
}

/** The run branch the deliver script pushes — `wicked/<run id>` (the engine names run worktrees by
 *  run id and the script pushes `wicked/<worktree basename>`) — or `null` when the run is unknown. */
export function deliverRunBranch(runId: string | null | undefined): string | null {
  // The id as the engine receives it — NOT trimmed: `" run "` takes the engine's hash tier, and a
  // trim here would announce `wicked/run` (Copilot on crew#736).
  const id = runId ?? '';
  // The charset alone is not a git ref component: `.run`, `run..next`, `run.lock`, `run.` are
  // illegal refs the engine must sanitize, so they name no branch here (Copilot on crew#736).
  // NTFS reserved device stems (`CON`, `con.txt`, `COM1`…) are rewritten and hashed by the
  // engine's `sanitize_worktree_id` too, so they name no branch either (Copilot on crew#736).
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  const refSafe = (x: string): boolean =>
    /^[A-Za-z0-9._-]+$/.test(x) && !x.startsWith('.') && !x.startsWith('-') && !x.includes('..') && !x.endsWith('.') && !x.endsWith('.lock') && !reserved.test(x);
  if (refSafe(id)) return `wicked/${id}`;
  // The engine's hashless COLON tier (core#345/#347): an id whose only illegal char is `:` (a
  // campaign-shaped `<label>:<repo>:a0`) names its worktree and branch with each `:` as `-`
  // (Copilot on crew#736). Any other shape takes the engine's hash-suffixed tier, which is not
  // re-derived here — the card then says "the run branch" rather than guess.
  if (/^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)+$/.test(id) && refSafe(id.replaceAll(':', '-'))) {
    return `wicked/${id.replaceAll(':', '-')}`;
  }
  return null;
}

/**
 * The gate card's first sentence for a NEW-PR delivery — what will ACTUALLY happen (F2). `runId`
 * names the branch (R2: the card used to print the literal placeholder `wicked/<run>`); without
 * one — the LAUNCH composer, before the run exists — it says "the run branch". The same sentence
 * is what `GET /repos/:id/deliver-target` answers, so launch and gate cannot disagree (R3).
 */
export function newPrTargetSentence(originUrl: string | null | undefined, runId?: string | null, forgeHostsOrUnknown: readonly ForgeHost[] | null = []): string {
  const kind = classifyDeliverOrigin(originUrl);
  const runBranch = deliverRunBranch(runId);
  const branch = runBranch !== null ? `branch ${runBranch}` : 'the run branch';
  // (crew#2032) The declared hosts are unknown and the origin's host is not built in: the deliver phase refuses.
  const unknownHost = unknownForgeHostOf(originUrl, forgeHostsOrUnknown);
  if (unknownHost !== null) return `Pushes nothing: ${unknownForgeHostsReason(unknownHost)}. The deliver phase refuses before staging anything; fix settings.json and relaunch.`;
  const forgeHosts = forgeHostsOrUnknown ?? [];
  // (crew#2011) A host the operator declared a GitHub host (`forgeHosts`): gh opens the pull request there, on the
  // repository the origin names, and nothing about it is conditional on gh guessing the host.
  const half = codeHalfOf(originUrl, forgeHosts);
  if (half !== null && half.declared && half.adapter === 'github') {
    const repo = githubRepoOn(originUrl, half.host);
    return repo !== null
      ? `Pushes ${branch} to ${repo} on ${half.host} (declared a GitHub host in forgeHosts) and opens a pull request there with gh's sign-in for ${half.host}; merge stays human.`
      : `Pushes ${branch} to origin on ${half.host} (declared a GitHub host in forgeHosts), but its URL names no owner/repository there, so the deliver phase refuses before staging anything. Point origin at <owner>/<repo> on ${half.host} and relaunch: a retry of this delivery refuses the same way.`;
  }
  // (crew#2011 C2) A GitLab host (gitlab.com, or a self-managed host declared in forgeHosts): glab opens the merge request
  // on the project the origin names, or adopts the one already open for this branch.
  if (half !== null && half.adapter === 'gitlab') {
    const project = gitlabProjectOn(originUrl, half.host);
    const declared = half.declared ? ' (declared a GitLab host in forgeHosts)' : '';
    return project !== null
      ? `Pushes ${branch} to ${project} on ${half.host}${declared} and opens a merge request there (or updates the one already open for it) with glab's sign-in for ${half.host}; merge stays human.`
      : `Pushes ${branch} to origin on ${half.host}${declared}, but its URL names no project there, so the deliver phase refuses before staging anything. Point origin at <group>/<project> on ${half.host} and relaunch: a retry of this delivery refuses the same way.`;
  }
  if (kind === 'github') {
    // R1: name the GitHub repository the pull request opens on, read off the origin URL (never
    // crew's registry label, never a credential).
    const repo = githubRepoOf(originUrl);
    return repo !== null
      ? `Pushes ${branch} to ${repo} on GitHub and opens a pull request there; merge stays human.`
      : `Pushes ${branch} to origin and opens a pull request; merge stays human.`;
  }
  if (kind === 'local') {
    // NOT a flat "no pull request is opened": `gh pr create` resolves every configured remote, not
    // only `origin`, so a checkout whose origin is a path while some other remote is a GitHub
    // repository can still get one (codex review of this PR, MEDIUM). The push DESTINATION is what
    // this read establishes; the pull request is stated as the condition it actually is.
    return (
      `Pushes ${branch} to origin (${(originUrl ?? '').trim()}) — a local path, so no pull request ` +
      'can be opened against it: unless another remote in this checkout is a GitHub repository gh ' +
      'resolves, the pushed branch IS the delivery.'
    );
  }
  const ado = adoRepoOf(originUrl);
  if (ado !== null) {
    return (
      `Pushes ${branch} to ${ado.org}/${ado.project}/${ado.repo} on Azure DevOps and opens a pull request there ` +
      "through its REST API, with the organization's Azure DevOps connection, else the daemon's credential; merge stays human."
    );
  }
  if (kind === 'other') {
    const host = originRemoteHost((originUrl ?? '').trim()) ?? 'that host';
    return (
      `Pushes ${branch} to origin (${host}) and opens a pull request only if gh resolves ${host} ` +
      'as a GitHub host it is logged in to; otherwise no pull request is opened and the pushed ' +
      'branch IS the delivery. Merge stays human.'
    );
  }
  if (originUrl === '') {
    return (
      `Pushes ${branch} to origin — but this repository has no \`origin\` remote, so the push ` +
      'will fail and nothing will be delivered. Add the remote first.'
    );
  }
  return `Pushes ${branch} to origin and opens a pull request; merge stays human.`;
}

/** Where a delivering launch on a repo would push, as `GET /repos/:id/deliver-target` answers it
 *  (R3): `'unknown'` when the origin could not be read — the sentence then claims nothing. */
export type DeliverTargetOrigin = DeliverOriginKind | 'unknown';

export interface DeliverTargetView {
  origin: DeliverTargetOrigin;
  /** `owner/repo` for an origin on github.com or ssh.github.com; `null` otherwise — including a
   *  `github` origin on another `*.github.com` host (gist, api), which names no repository. */
  githubRepo: string | null;
  /** {@link newPrTargetSentence} for the launch (no run yet): the deliver gate's own sentence. */
  sentence: string;
  /** (crew#720) `org/project/repo` for an Azure DevOps origin; `null` otherwise. */
  adoRepo: string | null;
}

/** The launch-time reading of the same origin preflight the deliver gate uses (R3, crew#730). */
export function deliverTargetView(originUrl: string | null | undefined, forgeHosts: readonly ForgeHost[] | null = []): DeliverTargetView {
  const unread = originUrl === null || originUrl === undefined;
  return {
    origin: unread ? 'unknown' : classifyDeliverOrigin(originUrl),
    githubRepo: githubRepoOf(originUrl),
    sentence: newPrTargetSentence(originUrl, undefined, forgeHosts),
    adoRepo: ((a) => (a === null ? null : `${a.org}/${a.project}/${a.repo}`))(adoRepoOf(originUrl)),
  };
}

/** The registered repo a launch's `repoRef` names — by id, then name, then checkout basename: the
 *  ONE matcher the launch's origin read and `GET /repos/:id/deliver-target` share. */
export function deliverRepoFor<R extends { id: string; name: string; root_path: string }>(
  repos: readonly R[],
  repoRef: string,
): R | undefined {
  // Three passes, so the precedence is real: an exact id never loses to an earlier repo whose
  // name or checkout basename collides with it (codex review, MEDIUM).
  return (
    repos.find((r) => r.id === repoRef) ??
    repos.find((r) => r.name === repoRef) ??
    repos.find((r) => r.root_path.split(/[\\/]/).filter((x) => x !== '').pop() === repoRef)
  );
}

const NO_DELIVER_AUTHOR = 'Commits carry: no git author could be resolved for this repository when this job was set up (git config user.name and user.email); the deliver commit is left to git, which refuses it without one.';

/** (crew#1667) The structured copy of the author sentence on a deliver card; absent on older cards. */
export function deliverAuthorOf(text: string): GitIdent | null | undefined {
  const match = /Commits carry: ([^<>\r\n]+) <([^<>\r\n]*)> \(the git author this repository resolves; the deliver commit is made with exactly it\)\./u.exec(text);
  if (match !== null) return { name: match[1]!, email: match[2]! };
  return text.includes(NO_DELIVER_AUTHOR) ? null : undefined;
}

/** crew#1471: GitHub's two noreply spellings, compared without case. */
function noreplyEmailMatches(email: string, login: string): boolean {
  const lower = email.toLowerCase();
  const suffix = `${login.toLowerCase()}@users.noreply.github.com`;
  return lower === suffix || (lower.endsWith(`+${suffix}`) && /^\d+$/.test(lower.slice(0, -(suffix.length + 1))));
}

export function deliverGateInstructions(opts: DeliverScriptOptions): string {
  const commits = opts.commitIdents === undefined ? '' : opts.commitIdents === null
    ? ` ${NO_DELIVER_AUTHOR}`
    : ` Commits carry: ${opts.commitIdents.author.name} <${opts.commitIdents.author.email}> (the git author this repository resolves; the deliver commit is made with exactly it). Committed by: ${opts.commitIdents.committer.name} <${opts.commitIdents.committer.email}> (the git committer this repository resolves).`;
  const pr = opts.revisesPr ?? null;
  // (crew#2032) A revision to a host whose forge status is unknown refuses like a new PR there, and the card says so.
  const target =
    pr !== null && unknownForgeHostOf(opts.originUrl, opts.forgeHosts === undefined ? [] : opts.forgeHosts) === null
      ? `Pushes ${deliverRunBranch(opts.runId) ?? 'the run branch'} onto pull request #${pr.number} (branch ${pr.headRef}); no new PR.`
      : newPrTargetSentence(opts.originUrl, opts.runId, opts.forgeHosts);
  // (crew#549) The SETTING wins over the env var, and the card names which one it read, because
  // "pin it now if it must differ" is not an instruction an operator can follow without knowing
  // where the pin lives.
  const configured = (opts.deliverIdentity ?? '').trim();
  const account = configured !== '' ? configured : (opts.ghAccount ?? null);
  const source =
    configured !== '' ? (opts.deliverIdentitySource === 'repo' ? "this repository's push identity" : 'the deliver identity setting') : 'GH_ACCOUNT';
  const configuredAccount = account !== null && account !== '';
  // (crew#940) The identity is pinned per command on a github.com origin: the token is the
  // account's own (or an exported GH_TOKEN), and git pushes with that same token.
  const github = githubRepoOf(opts.originUrl) !== null;
  const pinned = github && (configuredAccount || opts.ghTokenPinned === true);
  const knownOtherOrigin = !github && (opts.originUrl != null || opts.adoTarget != null);
  const noreply = opts.deliverAuthorNoreply !== true ? '' : knownOtherOrigin
    ? ' The GitHub noreply rule does not apply to this origin.'
    : ` Commit emails: both the author and the committer must be ${configuredAccount ? `${account}'s` : "the push login's"} GitHub noreply address (Settings: deliverAuthorNoreply); the phase refuses before staging anything otherwise, or when the push login cannot be read.` +
      (configuredAccount && opts.commitIdents != null
        ? (Object.values(opts.commitIdents).every((ident) => noreplyEmailMatches(ident.email, account!))
          ? ' Both pinned commit emails match the configured push identity.'
          : ' The pinned commit emails do not both match the configured push identity.')
        : '');
  const who = !github
    ? configuredAccount
      ? `Push identity: ${account} (${source}) applies to github.com origins only; this push uses whatever credential the remote's host takes.`
      : 'Push identity: none configured — pushes as whatever login gh holds (set the deliver identity in system settings, or this repository\'s push identity, to pin it).'
    : configuredAccount
      ? opts.ghTokenPinned === true
        ? `Push identity: ${account} (${source}), pinned by GH_TOKEN — the phase refuses if that token authenticates as anyone else.`
        : `Push identity: ${account} (${source}) — the phase pushes and opens the pull request with ${account}'s own gh token, whatever account gh has active.`
      : opts.ghTokenPinned === true
        ? 'Push identity: the login of the exported GH_TOKEN (no push identity configured).'
        : 'Push identity: none configured — pushes as whatever login gh holds (set the deliver identity in system settings, or this repository\'s push identity, to pin it).';
  // (crew#720) The provider credential preflight read at compose time: a missing credential is said
  // BEFORE approval, on the card, in the same words the phase refuses with.
  const cred = opts.credentials ?? null;
  const credSentence = cred !== null && cred.status === 'missing' ? `${cred.message} ` : '';
  const ado = deliverAdoTarget(opts);
  if (ado !== null) {
    // gh plays no part in an Azure DevOps delivery: the card names the credential instead.
    const how =
      cred !== null && cred.status === 'configured'
        ? `${cred.message} `
        : cred === null
          ? `Credential: the Azure DevOps connection for the organization, else the service principal (${ADO_SP_ENV.join(' / ')}) or ${ADO_PAT_ENV} from the daemon environment; the phase refuses before staging anything without one. `
          : '';
    return `${target} ${credSentence}${how}It refuses if origin no longer points at that repository.${commits}${noreply}`.replace(/\s+$/, '');
  }
  // (crew#2011 C2) GitLab: glab's sign-in for the host opens the merge request; gh and the GitHub push identity play no part.
  const gl = unknownForgeHostOf(opts.originUrl, opts.forgeHosts === undefined ? [] : opts.forgeHosts) === null ? codeHalfOf(opts.originUrl, opts.forgeHosts ?? []) : null;
  if (gl !== null && gl.adapter === 'gitlab') {
    const project = gitlabProjectOn(opts.originUrl, gl.host);
    const glTarget =
      pr !== null && project !== null
        ? `Pushes ${deliverRunBranch(opts.runId) ?? 'the run branch'} onto merge request !${pr.number} of ${project} on ${gl.host} (branch ${pr.headRef}); no new merge request.`
        : target;
    const how =
      cred !== null && cred.status === 'configured'
        ? `${cred.message} `
        : cred === null
          ? `Credential: glab's sign-in for ${gl.host} (glab auth login --hostname ${gl.host} --web --setup-git-credential-helper); a GITLAB_TOKEN in the daemon environment is not used, and the phase refuses before staging anything without the sign-in. `
          : '';
    const push = project !== null ? `git fetches and pushes https://${gl.host}/${project} with glab's sign-in, not git's own credential helpers.` : `git pushes with glab's sign-in for ${gl.host}.`;
    return `${glTarget} ${credSentence}${how}${push} It refuses if origin no longer points at that project.${commits}${noreply}`.replace(/\s+$/, '');
  }
  // Pinned, git pushes with the same token; otherwise the phase asks git which credential IT would
  // use for the remote's host and refuses when the two logins disagree (F-RC1-010).
  const git = pinned ? 'git pushes with the same token, not its own configured credential.' : "It refuses if gh's login and git's credential for the remote disagree.";
  return `${target} ${credSentence}${who} ${git}${commits}${noreply}`;
}

/**
 * Compose a PER-RUN workflow def: `base`'s phases (untouched — the shared def is never mutated)
 * plus the deliver phase appended last, under a run-scoped id. The caller registers the result
 * with the engine for THIS run only; nothing is written to the overlay dir and the composed id
 * never enters the user-workflow registry, so the catalog (`GET /workflows`) stays clean.
 *
 * `intent` is the run's problem statement — the PR title and commit subject are composed from it
 * (`core/deliver-text.ts`); omit it and they name the run id alone. `launch` carries what else is
 * known here (the repo, the daemon's own origin) so the phase's embedded fallback text names the
 * workflow, its phases and the run link, and so the script knows which daemon to ask for the
 * run-derived text at delivery time (crew#524).
 *
 * Throws when `base` already carries a `deliver` phase — appending a second phase with the same
 * id would be ambiguous at best; the caller launches such a def as-is instead (see
 * `CoreAdapter.launchRun`).
 */
export interface DeliverLaunchContext {
  repoRef?: string | null;
  apiOrigin?: string | null;
  /** DES-L9: the open PR this run revises — the deliver phase pushes onto its branch. */
  revisesPr?: RevisedPullRequest | null;
  /** The daemon's `GH_ACCOUNT` (for the gate card); `null` = unset. */
  ghAccount?: string | null;
  /** Whether `GH_TOKEN` is exported in the daemon environment (presence only). */
  ghTokenPinned?: boolean;
  /** (F2) The repo's `git remote get-url origin`, for the gate card's target sentence.
   *  `null`/absent = unreadable; `''` = read, and there is no `origin` remote. */
  originUrl?: string | null;
  /** (crew#549) The `deliverIdentityLogin` system setting — the login the push must run as. */
  deliverIdentity?: string | null;
  /** crew#1471: require the author and committer emails to match the push login's GitHub noreply address. */
  deliverAuthorNoreply?: boolean;
  /** (crew#737) Where that identity came from (the repository's pin or the daemon setting). */
  deliverIdentitySource?: 'repo' | 'setting';
  /** (crew#720) The provider credential preflight for the gate card (`null`/absent = none read). */
  credentials?: DeliverCredentials | null;
  /** (crew#2105) The Azure DevOps connection the launch found for the origin's organization ({@link DeliverScriptOptions}). */
  adoConnection?: AdoConnection | null;
  /** (crew#1667) The author and committer git resolves in the registered repository, read once
   *  at compose (the run worktree shares its config and does not exist yet). The c1 commit is made
   *  with exactly them and the card names the author. `null` = none could be resolved (the card
   *  says so; git decides at commit time); absent = not read (no sentence, e.g. a post-hoc delivery). */
  commitIdents?: { author: GitIdent; committer: GitIdent } | null;
  /** (crew#1352) The issues the launch resolved through the tracker set, for the embedded fallback's link-back. */
  trackerRefs?: DeliverTextFacts['trackerRefs'];
  /** (crew#2011) The operator-declared forge hosts (`forgeHosts` setting) the launch read; (crew#2032) `null` = unknown. */
  forgeHosts?: readonly ForgeHost[] | null;
}

/**
 * The `deliver` PLAN STEP a delivering PRESET launch hands the engine (DES-TEAMING-002 T3,
 * `LaunchOptions.deliverStepJson`): catalog `deliver`, id `deliver`, the same hardened push-and-PR
 * Tool command, gate-card instructions and evidence-floor pin as the composed phase below. The
 * engine appends it to the preset's plan and puts `deliver` in the floor, so the run stays ONE
 * team plan behind its `plan_approval` gate — crew never composes a def over a preset. The step
 * omits `depends_on` (compose gives `deliver` the step before it) and carries no
 * `verified_evidence` (a plan step cannot; DES rev 12 note 4: a recorded difference with no
 * runtime effect). `phases` only feeds the embedded fallback text.
 */
export function deliverPresetStep(
  /** The preset launched, or `null` for a user-composed plan. */
  presetName: string | null,
  phases: PhaseDef[],
  runId: string,
  intent?: string,
  launch: DeliverLaunchContext = {},
): { catalog: 'deliver'; id: string; instructions: string; executor: PhaseDef['executor']; validator_pin: string } {
  const apiOrigin = launch.apiOrigin ?? null;
  const revisesPr = launch.revisesPr ?? null;
  const facts = factsFromWorkflow({
    runId,
    intent,
    workflowId: presetName,
    repoRef: launch.repoRef ?? null,
    phases,
    runUrl: runUrlFor(configuredPublicOrigin(), runId),
    revisesPr: revisesPr === null ? null : { number: revisesPr.number, url: revisesPr.url },
    ...(launch.trackerRefs !== undefined ? { trackerRefs: launch.trackerRefs } : {}),
  });
  const phase = deliverPrPhase([], intent, {
    runId,
    facts,
    apiOrigin,
    revisesPr,
    ghAccount: launch.ghAccount ?? null,
    ghTokenPinned: launch.ghTokenPinned === true,
    originUrl: launch.originUrl ?? null,
    deliverIdentity: launch.deliverIdentity ?? null,
    deliverAuthorNoreply: launch.deliverAuthorNoreply === true,
    ...(launch.deliverIdentitySource !== undefined ? { deliverIdentitySource: launch.deliverIdentitySource } : {}),
    credentials: launch.credentials ?? null,
    ...(launch.adoConnection != null ? { adoConnection: launch.adoConnection } : {}),
    ...(launch.commitIdents !== undefined ? { commitIdents: launch.commitIdents } : {}),
    ...(launch.forgeHosts !== undefined ? { forgeHosts: launch.forgeHosts } : {}),
  });
  return {
    catalog: 'deliver',
    id: DELIVER_PHASE_ID,
    instructions: phase.instructions ?? '',
    executor: phase.executor,
    validator_pin: EVIDENCE_FLOOR_PIN,
  };
}

export function composeDeliverWorkflow(
  base: WorkflowDef,
  runId: string,
  intent?: string,
  launch: DeliverLaunchContext = {},
): WorkflowDef {
  if (base.phases.some((p) => p.id === DELIVER_PHASE_ID)) {
    throw new Error(
      `workflow '${base.id}' already has a '${DELIVER_PHASE_ID}' phase — launch it without deliver: "pr"`,
    );
  }
  const last = base.phases[base.phases.length - 1];
  // Run ids are UUIDs from the route, but the CLI path accepts caller-supplied ids — keep the
  // composed id inside the same safe charset `registerWorkflow` enforces for user defs.
  const safeRunId = runId.replace(/[^a-zA-Z0-9._-]/g, '_');
  // registerWorkflow enforces id.length <= 128; a caller-supplied CLI session id can be long.
  // Truncate the run-id TAIL, keeping the base+marker prefix intact (Copilot on #303).
  const composedId = `${base.id}-deliver-${safeRunId}`.slice(0, 128);
  const apiOrigin = launch.apiOrigin ?? null;
  const revisesPr = launch.revisesPr ?? null;
  const facts = factsFromWorkflow({
    runId,
    intent,
    workflowId: base.id,
    repoRef: launch.repoRef ?? null,
    phases: base.phases,
    runUrl: runUrlFor(configuredPublicOrigin(), runId),
    revisesPr: revisesPr === null ? null : { number: revisesPr.number, url: revisesPr.url },
    ...(launch.trackerRefs !== undefined ? { trackerRefs: launch.trackerRefs } : {}),
  });
  const anchor = base.phases[installAnchorIndex(base.phases)];
  const deliver = deliverPrPhase(anchor !== undefined ? [...anchor.depends_on] : last !== undefined ? [last.id] : [], intent, {
    runId,
    facts,
    apiOrigin,
    revisesPr,
    ghAccount: launch.ghAccount ?? null,
    ghTokenPinned: launch.ghTokenPinned === true,
    // F2 — the origin the push will actually go to, so the gate card cannot promise a pull
    // request on a remote that can never carry one.
    originUrl: launch.originUrl ?? null,
    deliverIdentity: launch.deliverIdentity ?? null,
    deliverAuthorNoreply: launch.deliverAuthorNoreply === true,
    ...(launch.deliverIdentitySource !== undefined ? { deliverIdentitySource: launch.deliverIdentitySource } : {}),
    credentials: launch.credentials ?? null,
    ...(launch.adoConnection != null ? { adoConnection: launch.adoConnection } : {}),
    ...(launch.commitIdents !== undefined ? { commitIdents: launch.commitIdents } : {}),
    ...(launch.forgeHosts !== undefined ? { forgeHosts: launch.forgeHosts } : {}),
  });
  return {
    // No `is_system` on purpose: core's overlay/register schema rejects unknown fields, and the
    // composed def is engine-input, not catalog data.
    id: composedId,
    phases: placeDeliverBeforeInstall(base.phases, deliver),
    // wicked-core#850: the per-run copy keeps the def's assurance contract — dropping it would
    // launch the run under the default contract and silently shed a declared `qe_acceptance`.
    ...(base.required_instruments != null ? { required_instruments: [...base.required_instruments] } : {}),
  };
}

/** The base phase a composed deliver goes BEFORE (the mcp-server drop-in's gated install). */
export const INSTALL_PHASE_ID = 'install';
/** core#820: the install's dry run. The consent gate reads its plan from the phase the gated unit
 *  DEPENDS ON, so deliver goes before the dry run, never between it and the install. */
export const INSTALL_PLAN_PHASE_ID = 'install-plan';

/** The phase deliver goes before: the install's dry run when there is one (core#820: the install
 *  keeps depending on its plan, which is where the consent gate reads the write targets), else the
 *  install itself; `-1` when the def has neither. */
export function installAnchorIndex(phases: readonly { id: string }[]): number {
  const plan = phases.findIndex((p) => p.id === INSTALL_PLAN_PHASE_ID);
  return plan >= 0 ? plan : phases.findIndex((p) => p.id === INSTALL_PHASE_ID);
}

/**
 * The one id-keyed compose rule (DES-mcp-server-workflow): when the base def carries a phase with id
 * `install` (or its dry run `install-plan`, which then takes the place of `install` below — core#820),
 * `deliver` takes `install`'s `depends_on` as its own (the caller built it so), `install`
 * then depends on `["deliver"]`, and `deliver` sits immediately before `install` in the array — so
 * the pull request exists when the install gate asks. Without an `install` phase, deliver is
 * appended after the last phase, as always. Pure: the base phases are not mutated.
 */
export function placeDeliverBeforeInstall<P extends { id: string; depends_on: string[] }>(phases: readonly P[], deliverPhase: P): P[] {
  const at = installAnchorIndex(phases);
  if (at < 0) return [...phases, deliverPhase];
  const next = { ...phases[at]!, depends_on: [deliverPhase.id] };
  return [...phases.slice(0, at), deliverPhase, next, ...phases.slice(at + 1)];
}
