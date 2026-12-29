# Sign in a helper and check its eligibility

A **seat** is a configured instance of an agent CLI. Several seats can use
the same CLI. For independent review of an ordinary Crew job, those seats
count as one helper. A teammate's [Crew identity](auth.md) and an agent's
provider login serve different purposes.

OpenCode is opt in. Crew uses it when you choose it for a job, or when no other agent can work.

## Choose your helpers

Start in Studio on the helper’s sign-in page. On a shared service, an
authorized person sets up the agents on the service computer. A teammate
who only opens Studio needs an identity on Crew and [a connection to it](auth.md#give-a-teammate-access).

| Helper | Where **Sign in** runs with the default container setup | What to prepare |
|---|---|---|
| Claude Code | A temporary login container | Use the account flow offered there. An existing host profile alone does not sign in the worker. |
| GitHub Copilot | A temporary login container | Finish the device authorization for the account intended for Copilot. A separate `gh` login handles delivery. |
| Codex | The service host | Make `codex` available to Crew. Complete the browser flow where its loopback callback can reach that host. |
| Pi | The service host | Make `pi` available to Crew. Use `/login`, finish the provider flow, then exit Pi. Required sign-in mode normally needs a human admin for this step. |
| OpenCode | The service host | Make `opencode` available to Crew and choose the provider. Select OpenCode explicitly if another helper can work. |

The [login handler](../packages/crew/src/api/seat-container-login.ts#L75)
chooses where login happens. For the three host logins it uses a temporary
profile. The agent’s subsequent governed work still uses the selected worker
runtime. A callback to localhost in a browser on another machine can land on
the wrong computer. Finish that flow at the service host. The tunnel to Studio
only forwards the port it names.

Check `GET /api/v1/roster` after sign-in. Try a short request before relying
on the helper for a job. For a code change, have a second eligible CLI and
provider ready. A judge or council may need additional agents. See
[what happens when there aren’t enough helpers](running-jobs.md#when-there-arent-enough-helpers).

## Where a seat's login lives

On the default container setup (`WICKED_SEAT_FLOOR=container`), the gateway
broker receives the login. Workers generally use placeholders. A Claude Code
worker on a Claude subscription receives the sign-in token itself. Core checks
for that token in the work before the step or delivery can succeed. Treat
worker output as private. See [terminal permissions](auth.md#terminals)
for Pi and other host operations.

On this floor the roster's `auth` is the broker's status, and the daemon sends no live request of
its own. The live check is the seat's own work on the floor: its last unit in the past 30 minutes
(a chat's answer is a unit too). One whose output came back ok, or whose answer the engine's
substance gate vetoed, makes `login_check` `live` (`probed_at` is when it answered). One that did not answer (the engine's turn ceiling fired, or the CLI failed) leaves
`login_check` at `status` and raises the `live_check_failed` warning. A seat that no step ran on in
that window reads `status` with no warning, and its `login_note` says only the broker answered. A
step the seat refused for want of a credential signs it out, as on the host floor. An environment
refusal (a trust prompt, a missing terminal) changes nothing: it came before any request.

### Interim host setup

With `WICKED_SEAT_FLOOR=host`, the engine uses a configuration directory for each CLI inside the worker home
(`WICKED_WORKER_HOME`, default `~/.wicked-worker`, or `worker_config_root` in the system settings):

| Seat | Configuration home | Credential |
|---|---|---|
| claude | `CLAUDE_CONFIG_DIR=<worker home>/claude` | OS keychain entry keyed by the config dir (see below); `.claude.json` records the account |
| codex | `CODEX_HOME=<worker home>/codex` | `auth.json` |
| pi | `PI_CODING_AGENT_DIR=<worker home>/pi` | `auth.json` |
| copilot | `COPILOT_HOME=<worker home>/copilot` | a token in the environment, or the OS keychain |
| opencode | `XDG_DATA_HOME=<worker home>/opencode/data` | `opencode/auth.json` |
| agy (Antigravity) | `HOME=<worker home>/agy` (agy has no configuration-home variable) | `.gemini/antigravity-cli/` under that home |

When the CLI’s roster record includes `login_invocation`, Studio shows the
command for signing in under its own home. A named helper shares the CLI’s
sign-in. Choosing **Sign in** for that helper opens the underlying CLI’s setup.

### Antigravity (agy)

Check the actual roster before relying on this helper. A service with
[`WICKED_AGY_PAUSED=1`](../packages/crew/src/api/roster-standing.ts#L200)
omits it. By default, the container setup prompts for a Gemini API key
when this helper is available. The interim host setup uses the installed `agy` and the
worker profile above. Availability for one role does not establish eligibility
for a review, judge or council.

### Third-party CLI terms of service

Crew drives the coding-agent CLIs you install, under your own accounts and subscriptions.
**It is your responsibility to confirm that driving a given CLI programmatically is
permitted by its terms of service.** For **Antigravity (`agy`)** the answer depends on
which credential the seat runs under, not on the fact that it is driven programmatically:

| Credential | Notes |
|---|---|
| Consumer Google account sign-in (OAuth) | The restricted path — do not run a governed seat this way |
| Gemini API key (`GEMINI_API_KEY`) | Terms differ by whether the project is billing-enabled; a free-tier and a paid-tier key are the same env var |
| Vertex AI (GCP project) | Enterprise terms; the clean path for programmatic use |

Crew **cannot detect which tier a key belongs to** — a free-tier and a paid-tier
`GEMINI_API_KEY` are indistinguishable at the seat. Configuring the seat's credential is
an assertion you are making, not a fact crew verifies. Review Google's current terms
before enabling that seat, and remove it from your roster if in doubt. The engine works
identically with any subset of the roster.

### When a seat runs as another user

The directories crew creates follow
the daemon's umask, as directories do in general: under umask `077` they are `0700`, and `0500` once published, so
only the daemon's own user can read the skills. If a seat or tool runs as another user and reads the published
skills, start the daemon under umask `022` before it first creates the skills root. Directories created earlier keep
their modes, because crew reuses a published generation at restart. To open an existing root, stop the daemon and
run `chmod -R go+rX ~/.wicked-crew/skills`; the published generation still verifies afterwards.

### Moving a Claude Code profile on macOS

Claude Code stores its OAuth token in the OS keychain (macOS: a generic password) under the service
name `Claude Code-credentials-<first 8 hex chars of sha256(CLAUDE_CONFIG_DIR)>`. `.claude.json` in
the config dir still records the account (`oauthAccount`), but it holds no token.

So when the worker home is **moved or renamed** (a new `worker_config_root`, a restored machine, a
copied config dir), `.claude.json` comes along but the token does not: the new path hashes to a
different service name. Every headless `claude` under the new dir then prints
`Not logged in · Please run /login`, while the file still looks signed in.

Use the Claude Code roster entry’s `login_invocation` to sign in under its configured directory. For this host example, set `WORKER_HOME` to the actual worker directory shown in Studio.

```sh
CLAUDE_CONFIG_DIR="${WORKER_HOME:?Set the actual worker home}/claude" claude    # then /login
```

No daemon restart is needed. The seat's next check picks up the new entry.

## How the host roster decides `auth`

`GET /api/v1/roster` reports each seat's `auth` (`signed_in`, `signed_out`, `not_required`,
`unknown`) and says where the reading came from in `auth_source`. In order of precedence:

1. **The seat's own refusal** (`auth_source: "seat-stderr"`). A ballot or a unit
   in which the seat said it has no working credential ("Not logged in", "No API key found",
   "OAuth session expired …", a 401) sets `signed_out` for 30 minutes, or
   until the seat's next successful output. The engine's frame is read in full: `kind`, `reason`
   (`not_logged_in`), `stderr`, `stdout` and `detail`. This flips the roster within the same run.
2. **The seat's auth-status check** (`auth_source: "probe"`, with `probed_at`). For claude
   (`claude auth status`) and codex (`codex login status`), the daemon runs the CLI's own check
   under the seat's configuration home. The check runs in the background, never on the request
   path. A signed-in answer is re-checked after 5 minutes and any other answer after 30 seconds, so
   a change can take several polls to appear. Changing the worker home
   discards every answer. Until the first check answers, a probed seat reads `unknown`, not
   `signed_in`, because a credential file is not a working login.

   A status command reads the stored login and never asks the provider. An OAuth login whose
   token expired and cannot be refreshed still reads signed in there (crew#645). So when the
   status command says signed in, the daemon also sends one short live request under the same
   configuration home: `claude -p` on haiku with no tools, no MCP servers and no session file, or
   `codex exec --ephemeral --sandbox read-only`, asking for the single word "OK". If the seat
   refuses it for want of a credential, it reads `signed_out` and its words become the
   `auth_evidence`. If the request times out or fails for another reason, the status answer stands.
   Antigravity uses `agy login --status` in the worker's home. A recognized response reports the
   worker's saved sign-in status. A model turn is checked separately.
3. **Local sign-in evidence** (no `auth_source`). For Pi and OpenCode, the daemon looks
   for a credential-shaped file. For Copilot, it checks for a token in the environment or
   a recorded user in `config.json`. These checks cannot confirm that the login still works.
   A refusal from the seat itself (1) takes precedence.

`login_check` says how far the reading was verified. `live` means the seat answered (or refused) an
authenticated request. `status` means only the status command answered. `unverified` means nothing
asked the seat: it has no status command, or its check has not answered or could not tell. Unless
the check is `live`, `login_note` explains why, starting "login unverified".

A launch (`POST /runs` with no `clisJson`, the adapter's own launches and `wicked-crew start`) first
waits up to 20 seconds for a missing or stale check. An expired login can read
`signed_out` before the launch routes work. A probed seat whose check still has not answered is
`council_eligible: false` ("login not verified yet"). Its `auth` stays `unknown`, so a chat still
offers it.

A seat whose `auth` is `signed_out` is `council_eligible: false`. At launch, the daemon hands the
engine such a seat as benched (`health.usable: false`), so no unit is routed to it. If the bench
leaves an evaluator unit with no seat distinct from its creator, the engine refuses the plan and
the run parks at a gate. It does not plan a self-graded run.

## Check how the work was constrained

Signing in establishes account access. For a governed build, Core also
considers whether the seat can enforce the required policy. A check before
a tool call and restrictions imposed by a sandbox are different controls.
A sandbox alone does not mean every command had a separate policy decision.

With `WICKED_SEAT_FLOOR=host`, governed steps need Claude Code with its
gate hook active or Codex with a bounded sandbox. A repository-bound job
also excludes Codex, including for judging. For independent review of
repository work, use the container setup. Chat availability alone cannot
establish eligibility. Check the roster, the actual attempt and
any refusal or `governanceUnenforced` event. A seat that lacks the required
controls may need the container setup. If the job stops, use the options
the job offers and check the next attempt’s record. For the engine’s rules
see [routing](https://github.com/mikeparcewski/wicked-core/blob/eef91c3d557b29ad5b75e4bfbf0353c940d8d8d1/src/distribute.rs#L265)
and [the host check](https://github.com/mikeparcewski/wicked-core/blob/eef91c3d557b29ad5b75e4bfbf0353c940d8d8d1/src/execute_wrapped.rs#L5865).

## Seat images

On the container floor each seat runs in its own image. The engine builds a missing image on first
use (a unit that needs it waits minutes while it builds); an operator's own image
(`WICKED_SEAT_IMAGE_<CLI>`) is never built, so a missing one is yours to rebuild or pull. `GET
/api/v1/system` reports image presence in the `seat_images` row using the
engine's `seat-image status --json`. Check the seats in use, the floor image
and any required base. An image missing only for an idle seat can appear
under `idleMissing` without degrading the row. A missing required image can
degrade the row or mark it down if it cannot be built.

The current engine doesn't report protection against image cleanup or VM disk
usage in this row. Check free space separately. When an engine supplies those
readings, an unheld image on a runtime that supports holding can degrade the
row. Reported disk usage degrades it at 75% and marks it down at 92%.

**Rebuild seat images** (`rebuild_seat_images`) is available for problems a
rebuild can fix. Crew hides it during a rebuild, at reported disk usage of
75% or higher, or when an operator image or a base without a recipe is missing.
A human operator or administrator can request
`POST /api/v1/system/seat-images/rebuild`. Only one rebuild runs at a time.
Follow its output on the row.
