# Seats: sign-in, the roster, and governed work

A **seat** is one coding-agent CLI (claude, codex, pi, copilot, opencode, agy) that the daemon runs
as a worker. This page covers two questions the daemon answers before it routes any work to a seat:
whether the seat can authenticate, and whether it enforces governance on its tool calls.

Builds that set `WICKED_AGY_PAUSED=1` at startup omit Antigravity
from CLI connections, sign-in checks and new work. This leaves stored credentials and earlier
run records intact. Remove the temporary pause once a managed sign-in and the first chat
response have been verified together. Other builds keep their existing roster by default.

## Where a seat's login lives

**Default (container floor, `WICKED_SEAT_FLOOR=container`):** sign each agent in once from studio →
Agents → **Sign in**, which opens that CLI's own login. Claude Code and GitHub Copilot sign in in a
disposable login container. Codex, Pi and OpenCode sign in with the host's own CLI and a throwaway
home under the gateway directory, because their browser logins call back to a loopback port that
only a host-side login can receive (wicked-core `src/seat_login.rs`, `host_login`). On a daemon that requires
sign-in, Pi's needs a human admin by default ([Terminals](auth.md#terminals)). Either way the
credential goes to the gateway's broker and every governed seat gets a placeholder, with one
exception: a Claude Code seat on a Claude subscription receives its sign-in token, and a guard fails
the step or refuses the delivery that contains it (wicked-core `src/seat_secret_guard.rs`). Nothing below
applies to it: a host login (`claude /login` on the host) does not sign a container seat in.

On this floor the roster's `auth` is the broker's status, and the daemon sends no live request of
its own. The live check is the seat's own work on the floor: its last unit in the past 30 minutes
(a chat's answer is a unit too). One whose output came back ok, or whose answer the engine's
substance gate vetoed, makes `login_check` `live` (`probed_at` is when it answered). One that did not answer (the engine's turn ceiling fired, or the CLI failed) leaves
`login_check` at `status` and raises the `live_check_failed` warning. A seat that no step ran on in
that window reads `status` with no warning, and its `login_note` says only the broker answered. A
step the seat refused for want of a credential signs it out, as on the host floor. An environment
refusal (a trust prompt, a missing terminal) changes nothing: it came before any request.

**Interim host floor (`WICKED_SEAT_FLOOR=host`)** — the rest of this section:

The engine runs every seat under its own configuration home inside the worker home
(`WICKED_WORKER_HOME`, default `~/.wicked-worker`, or `worker_config_root` in the system settings):

| Seat | Configuration home | Credential |
|---|---|---|
| claude | `CLAUDE_CONFIG_DIR=<worker home>/claude` | OS keychain entry keyed by the config dir (see below); `.claude.json` records the account |
| codex | `CODEX_HOME=<worker home>/codex` | `auth.json` |
| pi | `PI_CODING_AGENT_DIR=<worker home>/pi` | `auth.json` |
| copilot | `COPILOT_HOME=<worker home>/copilot` | a token in the environment, or the OS keychain |
| opencode | `XDG_DATA_HOME=<worker home>/opencode/data` | `opencode/auth.json` |
| agy (Antigravity) | `HOME=<worker home>/agy` (agy has no configuration-home variable) | `.gemini/antigravity-cli/` under that home |

Each seat's roster record carries `login_invocation`, the exact command that signs that seat in
under its own home. Studio's Agents page shows it with a Copy button.

### Antigravity (agy)

Antigravity, Google's agy CLI, is an official work seat from the wicked-core release containing
wicked-core#2220: it can build (a creator seat, on the OS-sandbox floor like codex and copilot) once it is
signed in. Council and judge duty follows once agy has a read-only lever; until then it is not asked for
ballots, judging, validation or triage. Governance names no model. Before that release the engine keeps agy
benched and routes nothing to it; the sign-in below works either way.

- **Container floor (default):** sign in from studio, Agents, **Sign in** on Antigravity. The login
  container has no network and asks you to paste a Gemini API key from Google AI Studio; agy itself
  never runs there. The key goes to the broker and a governed agy seat gets only a placeholder, sent
  through the gateway's Gemini route. The seat image pins agy 1.6.1 (`wicked-core seat-image build agy`).
- **Interim host floor:** the daemon runs whatever `agy` is on `PATH` under `HOME=<worker home>/agy`.
  Copy the **Sign in** command from Studio to run `agy login --no-browser` under that worker home.
  Open the Google authorization URL it prints and enter the one-time code in the same terminal.
  Crew checks that profile with `agy login --status`. The host floor uses the installed version of agy.
- Once admitted, a signed-out or unproven agy is never seated, and a failover never moves work onto an agy seat.

### Claude: the keychain entry is keyed by the config dir

Claude Code stores its OAuth token in the OS keychain (macOS: a generic password) under the service
name `Claude Code-credentials-<first 8 hex chars of sha256(CLAUDE_CONFIG_DIR)>`. `.claude.json` in
the config dir still records the account (`oauthAccount`), but it holds no token.

So when the worker home is **moved or renamed** (a new `worker_config_root`, a restored machine, a
copied config dir), `.claude.json` comes along but the token does not: the new path hashes to a
different service name. Every headless `claude` under the new dir then prints
`Not logged in · Please run /login`, while the file still looks signed in.

The remedy is to sign in once under the new dir, with the seat's `login_invocation`:

```sh
CLAUDE_CONFIG_DIR="<worker home>/claude" claude    # then /login
```

(Re-keying the old keychain item to the new service name in Keychain Access also works. Do not
script it through `security … -w`: that prints the token and puts it on a command line.)

No daemon restart is needed. The seat's next check picks up the new entry.

## How the roster decides `auth`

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
   a seat signed in from the System page turns green within a poll or two. Changing the worker home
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
3. **The credential file** (no `auth_source`). For seats with no status command (pi, copilot,
   opencode), the daemon checks that a credential-shaped file exists. A file can prove that a
   login happened, not that it still works; the seat's own refusal (1) is what catches that.

`login_check` says how far the reading was verified. `live` means the seat answered (or refused) an
authenticated request. `status` means only the status command answered. `unverified` means nothing
asked the seat: it has no status command, or its check has not answered or could not tell. Unless
the check is `live`, `login_note` explains why, starting "login unverified".

A launch (`POST /runs` with no `clisJson`, the adapter's own launches and `wicked-crew start`) first
waits, for up to 20 seconds, for any seat whose check is missing or stale. So an expired login reads
`signed_out` before the launch routes work. A probed seat whose check still has not answered is
`council_eligible: false` ("login not verified yet"). Its `auth` stays `unknown`, so a chat still
offers it.

A seat whose `auth` is `signed_out` is `council_eligible: false`. At launch, the daemon hands the
engine such a seat as benched (`health.usable: false`), so no unit is routed to it. If the bench
leaves an evaluator unit with no seat distinct from its creator, the engine refuses the plan and
the run parks at a gate. It does not plan a self-graded run.

## Governed work goes to seats that enforce governance

A seat **enforces input governance** when every tool call it makes is put to the engine's policy
gate before it runs:

- a seat that runs claude (the PreToolUse gate-hook is claude-only). The ACP-era admission
  (`acp_input_governance`) went with ACP; see the CHANGELOG.

Any other seat (today pi, codex, copilot, opencode and agy) runs a governed unit with its tool calls
unchecked, and the engine emits `governanceUnenforced` for it.

When the engine distributes a run, a **build** unit (the stage that writes) goes to a seat that
enforces governance whenever one is eligible, even if an ungoverned seat comes first in the roster.
Review and test units are unaffected: the evaluator-distinct rule moves them off the builder's seat,
and they run with a read-only write posture. If no eligible seat that enforces governance admits a
build unit, it is still routed, and its `unitDistributed.degradedReason` names the unit and the
ungoverned seat, so the operator sees it at the intake gate.

## Seat images

On the container floor each seat runs in its own image. The engine builds a missing image on first
use (a unit that needs it waits minutes while it builds); an operator's own image
(`WICKED_SEAT_IMAGE_<CLI>`) is never built, so a missing one is yours to rebuild or pull. `GET
/api/v1/system` reports them in the `seat_images` infra row, read from the engine's `seat-image
status --json`: whether each roster seat's image, the floor image and the operator's base are
present and held against the container runtime's image cleanup, plus the runtime VM's disk. The row
is degraded when an image is missing, not yet held on a runtime that can hold images
(`holdSupported`), the base is missing, or the VM disk reaches 75%; it is down when a missing image
cannot be built or the disk reaches 92%. A missing or unheld image the engine can build is a
needs-you item whose action is `rebuild_seat_images` ("Rebuild seat images"); the action is not
offered while a rebuild runs, while the VM disk is at or past 75% (free the disk first), or when a
missing image cannot be built (an operator's own image, or a base with no recipe). That calls `POST
/api/v1/system/seat-images/rebuild`: a person's only, one rebuild at a time, its live output on the
row.
