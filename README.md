# wicked-crew

Crew is the job engine for a team of coding agents. It assigns each step,
checks what came back and keeps the decisions with the job.

A refund appears twice in an export. An engineer wants a fix and a regression test.
An analyst needs a dashboard that uses the corrected total. The account team needs
three slides explaining the change. In Crew, each person can choose their agents and
start from the same project. Each job has its own steps, checks and record of who
made the decisions.

| What you need | Where to start | What to check before you use it |
|---|---|---|
| A fix you can merge | **Fix a bug** on a registered repository | Inspect the change, who verified it, the test results and the delivery decision. |
| A dashboard over live data | Build an app by chat and name the source | Inspect its queries and the review of the exact version. Grant write actions separately. |
| A presentation | **Document → Presentation** with a brief and source material | Check the rendered slides against the sources. Request review of the version you intend to share. A layout check alone cannot confirm the figures. |

[Install](#install--quickstart) · [Run your first job](#run-your-first-job) · [CLI and API](docs/running-jobs.md) · [Architecture and storage](docs/architecture.md) · [Team access](docs/auth.md) · [What’s tested](docs/whats-tested.md)

## How the pieces fit

Use all five Wicked Labs experiments together in **Studio**, the team workspace,
or bring the components you need to the agents you already use. **Crew** runs
jobs through the
[Core](https://github.com/mikeparcewski/wicked-core) runtime embedded in its service. **Garden**
provides skills and tools. **Estate** maps code and holds knowledge and memory.

**Interactive** is the editorial engine. It creates, versions, edits, restores and
exports documents and recordings. In
Studio the editor talks to Interactive through Crew. A request for an agent to draft
or restructure a document can start a Crew job. The result goes back to Interactive
as a version. Requesting review of a page sends the displayed version to Crew.
The four review roles cover intent, wording, accessibility and layout. One agent
can fill several roles. Editing the page leaves earlier reviews on their versions. [Check each reviewer’s version](docs/running-jobs.md#review-a-presentation-before-exporting)
before you share it. You can also use
[Interactive’s own CLI and API](https://github.com/mikeparcewski/wicked-interactive)
independently. For code jobs you can use Crew without opening Studio.

A **job** is a `run` in the API. A **seat** is a configured instance of an agent
program. An **operator** is someone or something authorized to direct the job.
Signing an agent in and giving a teammate access to Crew are separate steps.

## Install & quickstart

The steps below use a Mac. Set up the machine that will **run Crew**, even when you
plan to open Studio on another computer. Follow the
[installer guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md)
for the cluster setup and troubleshooting.

- Install Node.js **22.12.0 or newer**, npm and Git. Set your Git name and email.
  For CSV, XLSX or SQLite uploads choose Node 24.12+ on the 24 line, 25.1+ on the
  25 line, or a newer major. Node 25.0 lacks what uploads need.
- Enable Kubernetes in Rancher Desktop, select **dockerd (moby)** and set the
  kubelet's `pod-max-pids` to a positive value no greater than **4096**. Restart
  Rancher Desktop after changing it. Docker Desktop cannot set this limit. Crew uses a local, single-node cluster for
  governed workers. The installer checks it and installs Crew's components when ready.
- Have a coding agent account ready. [Check each helper’s sign-in needs](docs/seats.md#choose-your-helpers)
  on the service machine. For a code change, bring another eligible CLI
  on a separate provider for review. Some plans need more seats. For GitHub pull
  requests, sign in to `gh` on the service machine.
- Use Python 3.10 through 3.15 for Garden. Crew uses `uv` for the skills
  environment. The installer includes Garden, Estate and Vault with Crew and can
  install `uv` if missing. Check its readiness report before launching work.

```sh
npx -y wicked-installer@latest install wicked-crew wicked-interactive
export PATH="$HOME/.local/bin:$(npm prefix -g)/bin:$PATH"
wicked-crew version
```

This installs the versions the installer currently selects. To identify the source
you are reading, [this package](packages/crew/package.json) is **Crew 0.29.0**,
which requests `wicked-core-ts` **0.20.0** and Studio **0.25.0**. Crew looks for
**Interactive `^0.18.0`**. Check the printed versions and the
[bridge selection rules](#using-interactive) if your installation differs.

### Start with a named account

Run the next commands as the user who will run Crew. Replace the sample name and
actor ID. The first command prints a bearer token **once**. Save it privately. It
grants administrative access. Create it once, then use just the second command on
later starts.

```sh
wicked-crew token create --label "First administrator" --actor alex --kind human --trust admin
WICKED_CREW_AUTH=required wicked-crew serve
```

Leave this terminal running. Open <http://127.0.0.1:7701> and use your token.
In a second terminal, check `wicked-crew version` finds the same install.
Repeat the `PATH` export above if needed. Export `WICKED_CREW_TOKEN` from your
secret store in this client shell and run `wicked-crew status`. A working
daemon returns a JSON object with a `runs` array. On a new installation you
may see `{"runs":[]}`.
Read any warnings on standard error before starting work. A healthy HTTP listener
alone doesn't mean the cluster, skills and agents are ready.

Running `wicked-crew serve` with the default environment leaves authentication off.
Ordinary requests then act as the same local human administrator. Use named accounts
for attributable decisions, automation or sharing. Creating a token by itself does
not enable authentication. From another machine, use [HTTPS or an SSH tunnel](docs/auth.md#give-a-teammate-access).
The service still runs on the original computer. Preserve its state directory and
use the same database path when you restart it.

## Run your first job

1. In Studio, open **Governance → Helpers** and sign in to a CLI. Claude Code, Codex, GitHub
   Copilot, Pi and OpenCode are options. Choose OpenCode explicitly when another
   helper can work. Start a chat with one helper if you only need an explanation.
   For a job, check which roles the available helpers can fill.
2. Open **Repositories → Add a repository**. For a checkout you control on the
   service machine, choose **Register and onboard**. For a remote, supply its URL
   and choose **Clone and onboard**. Wait for onboarding and indexing. Attach it to a project
   if the job should use that project's context. A successful registration can
   still report an onboarding error.
3. Start **Fix a bug**. Try a specific brief such as “A refund on the last day of
   the month appears twice. Reproduce it with a fixture, fix the total and keep
   the fixture as a regression test.” Select the repository and turn off
   **Deliver as a pull request when done** for a local first run.
4. Read the plan and its checks. To inspect each step, turn off **Power mode**
   and select **Before every step** under **Ask me**. Power mode is the default
   for eligible repository presets and plans. It can change the work required
   as the diff develops.
5. At a gate, read the evidence and choose an offered action. Request changes
   when the test doesn't demonstrate the bug. When the job finishes, inspect its
   diff, review and acceptance result. A local job can finish without a push.

For the same journey with command examples, including preview, launch, recording
a decision and retrieving the evidence, see [Running jobs](docs/running-jobs.md).

### Choose the review

Crew normally assigns an independent check on code changes. On a full-assurance
launch, two named seats running the same CLI count as one. The engine can also
detect shared providers in container work. A second CLI alone cannot promise a
separate judge, reviewer and council. Inspect the roles the job still needs.

- **Add another helper** if the job needs independent review. Choose one that
  didn't create the work. A new account or model in the same CLI won't solve
  the duplicate-seat problem.
- **Allow a stand-in** where offered. This is a fresh session of a helper on
  the job, using a different model when available. Crew records the exception.
  A person can consent for the job or set a standing preference.
- **Reduced assurance** allows the builder to evaluate its own work on eligible
  jobs. It is a separate, explicit choice. Neither exception counts as
  independent review. A required acceptance check can still be outstanding.

An agent's review, the quality engineering (QE) verdict, permission to deliver
and the decision to merge are separate. Check [what each decision means](docs/running-jobs.md#read-the-result)
before relying on a completed job.

## Where Crew runs

| Setup | What you share | What stays on the service machine |
|---|---|---|
| One person | Use Studio, the CLI or REST on loopback. | Crew listens on `127.0.0.1:7701` by default. Its job database is `~/.wicked-crew/core.db`. |
| One Crew for a team | Give each person an identity. Reach Studio through HTTPS or an SSH tunnel to loopback. Team jobs and decisions are visible on that service. | The daemon, cluster, checkouts, credentials used to deliver and job history. A project organizes work within the service. |
| Several installations | Give each its own setup and queue. Continue work from an eligible open pull request or a document and its context. Optionally point Estate memory at a shared store. | Each service owns its active jobs, pending decisions, sign-ins and chat history. Handing off work starts a new job. |

For a shared service, read [who can act and what the team shares](docs/auth.md).
Setting `WICKED_RUNTIME=team` requires sign-in. The job database remains a local
file even when the team shares other stores. [Check which records persist](docs/architecture.md#what-survives-a-restart)
before moving a service.
Human operators need your trust with the machine. Operators can include automation,
and the person who requested the job can approve a delivery. Keep any separate
merge approval you require on the code host.

Estate’s prebuilt archives and Crew’s native Core packages target macOS and
glibc Linux on x64 and arm64, plus Windows x64. A missing Estate archive can
allow a Cargo build. Crew still needs the matching native Core package.

Native Windows cannot host container workers or governed runs that need
repository checks. On WSL2 keep the checkout inside the Linux distribution.
For native Linux the installer can recognize a local single-node kind or k3s
cluster. Install `bubblewrap` for the default host checks. See [Core’s worker cluster checks](https://github.com/mikeparcewski/wicked-core/blob/main/README.md#platform-support).
The full agent journey on native Linux and on Windows through WSL2 still
needs a run in those setups. Opening a remote browser doesn't move the cluster off the
machine running Crew.

### Accounts, network and data

Crew uses your own agent accounts. Check that your provider permits the way you
intend to use its CLI. Governed workers normally run in separate pods. The gateway
brokers credentials, with a Claude subscription exception described in
[Seats](docs/seats.md). A tool call's checks depend on the CLI and execution mode.
The default network policy permits outbound destinations through the gateway unless
you restrict them. Hosted models can receive prompts, code and source material.
Only connect repositories, services and accounts you are willing to use that way.

For a dashboard, first connect the source, test it and choose which projects can
see its structure. Agent row queries require separate permission and can send
results to the provider. App actions, issue tracker updates and approving a
one-seat app change have their own decisions. See [data sources and apps](docs/data-sources.md).

## Reuse context and decisions

Attach related repositories to a project, then check its graph. A support site
and billing service can both have a `refund` function. Search shows matches with
the owning repository. A shared index by itself establishes no call between those
two functions. [Project graphs](docs/running-jobs.md#projects-and-requirements)
also support impact queries and mapping business requirements against code.

A job can propose a lesson such as “Use the posting date when reconciling refunds.”
Check its scope and source before approving it. Eligible later briefs can recall
approved lessons. Use a rule when the team needs an enforceable check. Sharing
approved memory doesn't transfer the chat that prompted it or enroll a second
Crew in the first one's queue. See [memory and rules](docs/running-jobs.md#memory-and-rules).

**Voice is in beta.** Studio can use local `whisper.cpp` transcription. Crew
reports setup and model availability at `GET /api/v1/voice/status`. It needs a
`whisper.cpp` version later than 1.8.0, because 1.8.0 cannot report its version,
and a local model. When
streaming, a two-second pause after “yes” can confirm before you finish
speaking. Use the on-screen buttons for decisions. [Coverage and limits](docs/whats-tested.md)
separates component tests from complete journeys.

## Using Interactive

Crew starts the document service on demand. On macOS and Linux, including WSL2,
it checks the first `wicked-interactive` executable on `PATH` and its package
version. If it's missing, unreadable or out of range, Crew can fetch the
selected version with `npx`. Native Windows skips the `PATH` check and tries
`npx` directly. Check the startup line for the range. Set `WICKED_INTERACTIVE_SPEC` to a full version, a caret or
tilde range, or space-separated comparisons with three-part versions. A tag,
wildcard, union, path or package name falls back to the default. An override
with a lower minimum can trigger a warning and lack operations the editor uses.
See the [resolver](packages/crew/src/interactive/bridge-pool.ts#L213) and
[version selection tests](packages/crew/tests/interactive-bridge-spec.test.ts#L155).

## Find the installed skills

Automatic discovery requires **wicked-garden 12.68.0 or newer**. Once a usable
source is selected, Crew publishes a versioned copy of its skills. Check the
`skills.garden` and base skill findings in `GET /api/v1/diagnostics` if launches
fail. A selected explicit source is your responsibility. For automatic discovery,
older versions are skipped. In the following order, crew uses the first garden it finds
that meets the applicable checks.

1. `WICKED_CREW_SKILLS_SOURCE`, a garden root you point it at on purpose.
2. Claude Code's plugin cache (`<config dir>/plugins/cache/wicked-garden/wicked-garden/<version>`).
3. The installer's copy for Claude Code (`<config dir>/plugins/wicked-garden`).
4. The npm-global package (`npm i -g wicked-garden`): the `wicked-garden` command on PATH, then a
   `wicked-garden` installed beside crew's own package.
5. Codex's plugin cache (`<CODEX_HOME or ~/.codex>/plugins/cache/<marketplace>/wicked-garden/…`).

`<config dir>` is each directory in `$CLAUDE_CONFIG_DIR`, in order, then `~/.claude`; every config dir's cache
is searched before any installer copy.

If the required base skill is missing, a fresh installation can answer health
requests while refusing jobs and onboarding. Fix the version or missing tool
named by the finding, restart Crew and check `wicked-crew status` again.
An existing published generation can remain in use until refreshed and published.
See [how Crew selects a source](packages/crew/src/skills/plugin-source.ts#L479).

## Operate the service

`--port` or `CREW_PORT` selects a port. `--db` selects a local job database.
Use a separate state directory and port for each independent service. Start with
[authentication and storage](docs/auth.md) for a shared setup. [Campaign
budgets](docs/campaign-budgets.md) explains which limits the campaign API enforces.

### Start on login

Install Crew in a durable location first. Stop the foreground service before
registering the login service on the same port. Keep your chosen authentication
mode when you do this. For the named account example, register the service
as the same user with the original state directory and database path.

```sh
WICKED_CREW_AUTH=required wicked-crew serve --install-service
```

Wait for startup, then run `wicked-crew status` from the client shell where
you exported `WICKED_CREW_TOKEN`. The service registration sets the sign-in
policy. Each client still needs its own token. [Confirm your identity](docs/running-jobs.md#check-that-you-are-talking-to-the-right-service)
before inviting anyone else.

Use `wicked-crew serve --uninstall-service` to remove it. Include the same
`--port` on each command if you chose a different one. On macOS Crew creates
a per-user LaunchAgent and on Linux a systemd user unit. On Linux run
`loginctl enable-linger $USER` so it starts at boot without a login session. Windows prints a Task
Scheduler recipe. At the default port the service names are
`com.wickedagile.wicked-crew` and `wicked-crew.service` respectively. Other
ports have separate names. Read `<state home>/daemon-stdout.log` for startup
errors.

The login service installer captures selected environment variables including `PATH`,
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GH_ACCOUNT` and `WICKED_*`. It omits
secret-like names and URLs with passwords. Check the omitted names, especially
if you use a custom token file or a team database. Make sure any required
secrets are available to the service independently. Reinstall the service
after changing its environment.

### Upgrade or troubleshoot

1. Compare `wicked-crew version` with `GET /api/v1/diagnostics` on the running
   port. The former reports the installation your shell found.
2. For a planned restart, send `POST /api/v1/maintenance` with `{"drain":true}`.
   Poll `GET /api/v1/maintenance` until `idle` is true. A drain refuses new
   launches, resumptions and gate answers that would start work. Send
   `{"drain":false}` to cancel the drain. A restart also clears it.
3. Restart the service after the update. Recheck authentication, the selected
   skills, agent sign-ins and the local cluster before launching a job.

For a project-local npm install, the direct dependencies include `ws ^8.23.0`
and `cross-spawn ^7.1.1`. Check nested copies resolved through the WebSocket
plugin and MCP SDK too. Older root pins or overrides can affect the versions
your project uses.

## Building from source

Compare `wicked-core-ts` and `wicked-studio` in [Crew's package manifest](packages/crew/package.json)
with the `node_modules/wicked-core-ts` and `node_modules/wicked-studio` entries
in [the workspace lockfile](package-lock.json). If they differ, use a checkout
with a matching lockfile before building. The bundler copies the installed
Studio files, so check the installed version when a feature is missing.

From a complete checkout, install the workspace dependencies with `npm ci`.
Choose one build at the repository root.

| Command | Result |
|---|---|
| `npm run build` | Compiles the daemon and bundles the Apps server. A clean build without `dist/studio` serves the API and WebSocket without the browser console. |
| `npm run build:with-studio` | Also copies the installed Studio distribution into `packages/crew/dist/studio`. |

For a source build, substitute `node packages/crew/dist/cli/index.js` for
`wicked-crew` in the examples. Check the shell and service use the same build.
The daemon exposes REST under `/api/v1` and events on `/ws`. Crew also uses
a local event bus for integrations including Interactive. The bus path uses
`--bus-db` or `WICKED_BUS_DB` first. An explicit file must be named
`bus.db`. Otherwise Crew uses `$WICKED_BUS_DATA_DIR/bus.db`
if set, then `<core db>.bus/bus.db`. If Crew reports an unavailable
bus, the service may still answer requests. Resolve the warning before
relying on handoffs.

[API types](packages/crew-api-types/README.md) are published separately.
The [package guide](packages/crew/README.md) covers the installed CLI.
The [Studio repository](https://github.com/mikeparcewski/wicked-studio)
contains the browser source.

See [what's tested and what still needs a run](docs/whats-tested.md) for links
to individual checks. No entry claims a release pass.
