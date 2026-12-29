# wicked-crew

Crew is the job engine. It routes work to the agent CLIs your team uses and
records the steps, checks, decisions and exceptions. Open **Studio**, the team
workspace bundled with Crew, to follow that record in your browser.
You can also start jobs through the REST API or from the terminal.

Start with a bug fix and ask for a test that reproduces it. Build an app over
the corrected data, or use **Interactive**, the editorial engine, to make a
presentation in Studio. A request to review a page sends that version to Crew.
A later edit needs its own review.
Each workflow has its own checks. Review the evidence appropriate to the
result before you share it.

[Complete guide](https://github.com/mikeparcewski/wicked-crew/blob/main/README.md) · [Architecture and storage](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/architecture.md) · [Job walkthrough](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/running-jobs.md) · [What’s tested](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/whats-tested.md)

## Requirements

The [installation guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md)
walks through the Mac setup. Prepare the computer that will run the service.

- Node.js **22.12.0 or newer**, npm, Git with name and email, and Python 3.10
  through 3.15 for Garden. File and SQLite data source uploads require Node 24.12+ on the 24
  line, 25.1+ on the 25 line, or a later major.
- A single-node local Kubernetes cluster for workers. On Rancher Desktop,
  enable Kubernetes, choose **dockerd (moby)** and set the kubelet's
  `pod-max-pids` to a positive value no greater than **4096**.
- For repository work, check the
  [service host requirements](https://github.com/mikeparcewski/wicked-core/blob/main/README.md#platform-support).
  Native Windows cannot run container workers or governed jobs requiring
  repository checks. On WSL2 clone inside the distribution. On Linux install
  `bubblewrap` for host checks. Before starting a job, review
  [which checks can run on the service machine](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md).
- `uv`, `wicked-estate`, `wicked-vault` and **wicked-garden 12.68.0 or newer**.
  The family installer handles dependencies and checks readiness. Installing
  the Crew npm package alone leaves setup work.
- Your own coding agent accounts. One signed-in helper can answer a chat.
  For independent review of code changes, use different CLIs and providers.
  Some jobs also need a separate judge or council. Use the service machine's
  code host account for delivery. On the default worker setup, Codex, Pi and
  OpenCode need a CLI on the service host for login. Claude Code and GitHub
  Copilot use a temporary login container. A Claude subscription worker
  receives the sign-in token. Give helpers access only to code and tools
  you trust with that account. See [helper setup](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/seats.md).

## Quick start

```sh
npx -y wicked-installer@latest install wicked-crew wicked-interactive
export PATH="$HOME/.local/bin:$(npm prefix -g)/bin:$PATH"
wicked-crew version
```

The installer selects current packages. This README describes Crew **0.29.0**,
`wicked-core-ts` **0.20.0** and Studio **0.25.0**. For the document service
on macOS and Linux, including WSL2, Crew checks the first `wicked-interactive`
executable on `PATH` against `^0.18.0`. It can fetch a compatible version with
`npx` when needed. Native Windows skips the `PATH` check and tries `npx` directly.
`WICKED_INTERACTIVE_SPEC` accepts a full version, caret or tilde range,
or space-separated comparisons with three-part versions. Check the
startup line for the selected range.

Create the first administrator once as the service user. Replace the sample
ID. Store the token privately when printed. It is shown only once.

```sh
wicked-crew token create --label "First administrator" --actor alex --kind human --trust admin
WICKED_CREW_AUTH=required wicked-crew serve
```

Leave the daemon running. Open <http://127.0.0.1:7701> with your token.
In **Helpers**, sign in to Claude Code, Codex, GitHub Copilot, Pi or OpenCode.
Choose OpenCode explicitly if another helper is available. Check the roster
for current work and review eligibility. Register a repository on the daemon's
machine and wait for onboarding.

For a shared installation, issue each person a separate ID and token. Use
HTTPS or an SSH tunnel to loopback. The cluster stays with the daemon.
Without `WICKED_CREW_AUTH=required` or the team profile, the default local
service treats ordinary callers as a single human administrator. Read
[access and storage](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/auth.md)
before sharing.

## Launch a job on the running service

In a second terminal, check `wicked-crew version` and repeat the `PATH` export
above if needed. Export `WICKED_CREW_TOKEN` from your secret store in this
client shell. Run `wicked-crew status` to see jobs and health warnings. Replace
`billing` with the ID of a registered repository. This request starts a
phased bug fix that requests confirmation at each step and asks for no push.

```sh
printf 'Authorization: Bearer %s\n' "${WICKED_CREW_TOKEN:?Set your client token}" |
  curl --silent --show-error --fail-with-body --header @- \
    -H 'Content-Type: application/json' \
    -d '{"problem":"Reproduce the duplicated month-end refund with a fixture. Fix the export total and retain the test.","repoRef":"billing","workflow":"bug","power":false,"humanConfirm":"all","deliver":"none"}' \
    http://127.0.0.1:7701/api/v1/runs
```

Read the returned `runId` and follow the job in Studio or with
`wicked-crew status --run RUN_ID`. Check the requested decisions before
answering. A gate can require a specific action or plan version.

An agent with `operator` trust can answer ordinary gates, including a delivery
gate. Check who answered in the job record. If your team requires a second
person to review a merge, enforce that review on your code host.

- **Power mode** is the default for eligible repository presets and plans.
  It can adjust the checks to the changed files and overrides launch-level
  `humanConfirm`. Use `power:false` to keep your chosen phase confirmations.
- **Review** normally goes to a different agent for code changes. Duplicate
  seats of one CLI don't count. `409 stand_in_choice` means no job started.
  Add another eligible helper or allow a labelled fresh session for the job.
  Reduced assurance permits self-review. Both exceptions require a person's
  choice with sign-in on. Neither counts as independent review.
- **Acceptance** is separate from review. When the run contract requires
  `qe_acceptance`, a passing verdict attributable to the run is required for
  delivery unless a recorded waiver or skip applies. Check
  `GET /api/v1/runs/:id/acceptance` and the job's evidence. HTTP success
  alone says only that the read worked.

## Other ways to work

Studio's document editor uses Crew to reach Interactive. Crew can run an agent
job to write a draft, apply structural feedback or review a chosen version.
Interactive manages versions and exports. Use
[Interactive independently](https://github.com/mikeparcewski/wicked-interactive)
for direct work through its own CLI or API.

A normal app turn checks the candidate and requires a distinct reviewer.
Where a one-seat turn is enabled, the checked candidate waits for a person
to preview and accept it. An accepted version carries no independent review.
Grant agent row access separately from structure access and app actions.
See [data sources and apps](https://github.com/mikeparcewski/wicked-crew/blob/main/docs/data-sources.md).

## CLI reference

| Command | What it does |
|---|---|
| `version` | Show the local Crew, Core binding and bundled Studio versions. |
| `token create` | Create an identity token. Specify trust explicitly. The CLI default is admin. |
| `serve` | Start the daemon, REST API, `/ws` and bundled Studio. Use `--port` or `CREW_PORT` to change ports. |
| `start --repo ID --workflow bug --problem "…"` | Boot a daemon and launch a job using the service's delivery defaults. |
| `resume --session ID` | Boot a daemon and resume a persisted job. |
| `status [--run ID]` | Read jobs and warnings from a running daemon. |
| `gate --run ID` | Approve an ordinary pending gate. `--reject` declines. `--amend "…"` alone approves with a note. |
| `mcp` | Expose Crew as a stdio MCP server backed by the running daemon. |
| `governance replay FILE --dry-run` | Inspect a governance outbox before replay. |
| `governance migrate --to-team --dry-run` | Preview copying local governance events into the team store. |
| `qe migrate --to-team --dry-run` | Preview copying local QE ledgers to the team store. |
| `audit ship --dry-run` | Inspect the audit records a team installation would send. |

`start` and `resume` each boot a service. Don't run them alongside `serve`
on the same database and port. The primary job store defaults to
`~/.wicked-crew/core.db`. An explicit `--db` takes a local path or `:memory:`.
Only a file keeps the job database across restarts. The team profile requires
sign-in and leaves the job store local. Separate installations can share
selected context without sharing a queue or pending approvals.

[Repository](https://github.com/mikeparcewski/wicked-crew) · [API types](https://www.npmjs.com/package/wicked-crew-api-types) · [Engine](https://github.com/mikeparcewski/wicked-core) · [Console](https://github.com/mikeparcewski/wicked-studio)

MIT
