```
          _      _            _
__      _(_) ___| | _____  __| |       ___ _ __ _____      __
\ \ /\ / / |/ __| |/ / _ \/ _` |_____ / __| '__/ _ \ \ /\ / /
 \ V  V /| | (__|   <  __/ (_| |_____| (__| | |  __/\ V  V /
  \_/\_/ |_|\___|_|\_\___|\__,_|      \___|_|  \___| \_/\_/
```

# wicked-crew

**The harness for the coding agents you already use. Intent in. Gated work out.**

*Your coding agents do the work. A different agent checks it against your rules. You get the
evidence.* By default a different agent reviews the work. When none can, the job stops unless you
launch it as "reduced assurance", which is labelled on the job, every gate and the delivery. A
saved workflow may require fewer checks; its requirements are listed in the receipts.

crew runs the jobs studio starts, with your agents in sandboxes. When you launch a preset or a plan
on a repository, power mode is on by default: the code-writing step runs as one agent's
checkpointed turns, rigor re-scored from the diff. In power mode a failed review or a qualifying
build-check failure goes back to the builder, up to three hand-off attempts in all; other failures
pause for your judgment. A phased job retries, escalates or stops. Gates report the checks that
actually ran, and an unverified pass is labelled. Built-in feature, bug-fix, migration, MCP-server
and editor-plugin jobs pass acceptance testing before delivery, unless a labelled waiver or skip
says otherwise; a plan you compose yourself, or a build continued from a chat, requires none.
Studio is where you direct the work, crew runs and checks it, garden supplies the skills, and
estate holds the record. crew also connects your databases, files, APIs and issue trackers: apps you
build by chat read them, and agents read a database only through one data gate, under switches only a
person sets.

- **Your agents, sandboxed.** The coding-agent CLIs you already use (Claude Code, Codex, GitHub
  Copilot, OpenCode, Pi) run as workers in hardened containers, on your own accounts and plans.
  Your keys stay in a credential broker and a container sees placeholders, with one exception: a
  Claude Code seat signed in with a Claude subscription receives that sign-in token, and a guard
  checks every unit's diff and the delivery for it. No billing, no accounts, no model reselling.
- **A different agent reviews the work.** By default, review goes to an agent other than the one
  that built it, against your rules (a saved workflow can declare a weaker assurance contract). When only the builder could review it, the job stops and waits, unless
  you launch it explicitly as "reduced assurance", which is labelled on the job, every gate and the
  delivery. crew never turns that on for you.
- **Tested before delivery, with the evidence.** The built-in workflows that change your app
  (`feature`, `bug`, `migration`, `mcp-server`, `editor-plugin`) are not delivered until QE acceptance
  reads an attributed PASS, unless the run's own diff score waives it or you skip it with a reason,
  and either is labelled; a plan you compose yourself requires none. A gate says what it checked.
  In power mode, a failed review or qualifying build-check failure goes back to the builder, for up
  to three hand-off attempts in all; other failures pause for your judgment. A phased job retries,
  escalates or stops. Gates report the checks that actually ran, and an unverified pass is
  labelled. Jobs are durable workflows defined as data, crash-resumable, and exportable as evidence.

Under the hood it's a daemon (`wicked-crew serve`) plus CLI and the bundled studio console. The
engine underneath is **wicked-core**. (In the API and the code a job is a *run*, and an agent is a
*seat*.)

> **One machine today.** Loopback only, in-process engine, local bus. Agents run in containers on
> this machine, and model traffic leaves through the credential broker to the providers you signed
> in. crew itself also connects to the data sources and trackers you register, and the first time a
> Toolbox-run source is used it downloads MCP Toolbox for Databases (about 155 MB) from Google's
> release bucket. The execution seam is built for a remote runner, but remote/distributed execution
> is **not shipped**: crew runs on a single host. No cluster, no horizontal scale.

## Install & quickstart

**Requirements:** Node.js 22.12 or newer / npm · **uv** (the daemon builds its skills environment with
`uv sync`; without uv every job launch is refused) · **git** · a local Kubernetes cluster (Rancher Desktop,
below) · two coding-agent CLIs you can sign in, so a different one reviews the work (the install guide uses
Claude Code and Codex) · **wicked-estate** and **wicked-garden** — both installed for you by
the family installer (and uv too, when it is missing). The fastest path is the installer:

```bash
npx -y wicked-installer@latest install wicked-crew wicked-interactive
wicked-crew serve           # start the daemon
# then open http://127.0.0.1:7701
```

That also installs crew's requirements (wicked-estate, wicked-garden, wicked-vault, and uv when missing).
The [install guide](https://github.com/mikeparcewski/wicked-installer/blob/main/docs/INSTALL.md) has the full path.

The installer puts estate's prebuilt binaries (and uv, when astral's installer places it) in `~/.local/bin`,
which is **not** on macOS's default PATH — put the directory on PATH so the daemon and your shell find
them: macOS (zsh) `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile` then open a new
terminal; Linux (bash) the same line into `~/.profile`; Windows `%USERPROFILE%\.local\bin` (astral's
uv installer adds it to the user PATH; otherwise add it via Environment Variables). If your shell
can't find `wicked-crew` itself, npm's global bin directory is not on PATH: add `$(npm prefix -g)/bin`
(macOS, Linux) or the directory `npm prefix -g` prints (Windows).

Crew imports `ws` in its WebSocket handlers, and its WebSocket plugin also uses it. The MCP SDK's
stdio transport imports `cross-spawn`; Crew does not import that package directly. Crew declares
`ws ^8.23.0` and `cross-spawn ^7.1.1` as direct runtime dependencies to keep patched minimums in
the published package. The source lockfile alone does not set a minimum for installed packages.
After an upgrade, check the copies
resolved by `@fastify/websocket` and `@modelcontextprotocol/sdk`, including nested copies.
In project-local installs, older root pins or incompatible transitive constraints can retain copies
below `ws 8.23.0` or `cross-spawn 7.1.1`. Raise incompatible root pins; if another dependency keeps an
older copy at root, use the project's root `overrides`. A dependency's own overrides cannot change
the project's policy.

If a garden older than 12.68.0 is already installed, the installer may keep it; crew's blocking `skills.garden`
finding then names its version and where it was found. Update that copy (for the npm package,
`npm install -g wicked-garden@latest`) and restart `wicked-crew serve`.

Uploading a file or a SQLite database as a data source needs Node.js 24.12, 25.1 or later. The
daemon needs a local Kubernetes cluster (Rancher Desktop, with the kubelet's `pod-max-pids` set to 4096 or less
(the install guide shows how); Docker Desktop can't set the pod PID limit wicked needs, and the installer
reports it as not ready), running and
installed once for crew: `npx wicked-installer` (0.10.0 or later) runs the install when the cluster can hold seats,
or run crew's own engine binary by hand (`<platform>` is `darwin-arm64`, `darwin-x64`, `linux-x64-gnu`,
`linux-arm64-gnu` or `win32-x64-msvc`):

```sh
"$(npm root -g)/wicked-crew/node_modules/wicked-core-ts-<platform>/wicked-core" cluster install \
  --admin-context rancher-desktop --home ~/.wicked-crew
```

On Rancher Desktop, choose the dockerd (moby) container engine (Preferences → Container Engine). With containerd,
crew's floor images aren't visible to the kubelet and seats won't start (wicked-core#1449).

Governed agents run each CLI's headless mode in a hardened seat pod (crew builds the seat images with
the container CLI on first use, into the store the cluster shares), and you sign each agent in once from
studio's Helpers page. Governed work needs two agents signed in, so one reviews the other's work: any two of
Claude Code, Codex, GitHub Copilot, OpenCode and Pi (the install guide signs in Claude Code and Codex). With one,
a job that changes or reviews code waits at a gate unless you launch it as "reduced assurance".
`WICKED_SEAT_FLOOR=host` keeps the labelled interim host floor instead. Claude Code
and GitHub Copilot sign in through a login pod; Codex, Pi and OpenCode sign in with their host CLIs and a
temporary home. Either way the credential goes to the broker and the seat sees a placeholder, except
a Claude Code seat on a Claude subscription, which receives its sign-in token (a guard fails the step
or refuses the delivery that contains it).
Seat images ship for Claude Code, Codex, GitHub Copilot, OpenCode and Pi. Antigravity's image is
defined but its seat is benched by default, and a local model or custom
binary needs your own image (`WICKED_SEAT_IMAGE_<CLI>`, offline seats only). `WICKED_SEAT_FLOOR=host` keeps the labelled interim host floor instead; there, only
claude and codex are given governed work.

To install crew by hand instead (advanced), install its requirements first: uv from
https://docs.astral.sh/uv/, then wicked-estate and **wicked-garden 12.68.0 or later** (crew refuses
every launch until it finds one):

```bash
npx wicked-installer install wicked-estate wicked-garden
npm install -g wicked-crew
wicked-crew serve
# then open http://127.0.0.1:7701
```

**crew needs wicked-garden ≥ 12.68.0.** Garden ships the skills every governed worker follows,
including the base skill `wicked-garden-governed-worker` and the `wicked-garden-apps` skill an app's
chat builds with. crew does not vendor it, so install it once:

```bash
npx wicked-installer install wicked-garden    # or install the wicked-garden plugin in Claude Code
```

crew uses the first garden it finds, in this order:

1. `WICKED_CREW_SKILLS_SOURCE`, a garden root you point it at on purpose.
2. Claude Code's plugin cache (`<config dir>/plugins/cache/wicked-garden/wicked-garden/<version>`).
3. The installer's copy for Claude Code (`<config dir>/plugins/wicked-garden`).
4. The npm-global package (`npm i -g wicked-garden`): the `wicked-garden` command on PATH, then a
   `wicked-garden` installed beside crew's own package.
5. Codex's plugin cache (`<CODEX_HOME or ~/.codex>/plugins/cache/<marketplace>/wicked-garden/…`).

`<config dir>` is each directory in `$CLAUDE_CONFIG_DIR`, in order, then `~/.claude`; every config dir's cache
is searched before any installer copy.

Without garden, `/health` still answers `"status":"ok"` (the daemon
serves so studio can load and show the problem) and carries the missing base skill as an
error-severity finding in its `warnings` list — the same finding object as `baseSkill.finding` and
`/diagnostics.skills.findings[]`. Every launch and every **Register & onboard** is refused with that
reason, and nothing is registered. A garden older than 12.68.0 that discovery finds is never used (a
`WICKED_CREW_SKILLS_SOURCE` you set is not judged). At first boot, that
`skills.garden` warning names the version found, where it was found, and the version required.
Launches and onboarding answer `422 garden_required` until a newer garden is installed and the
daemon restarts. A refresh (`POST /api/v1/skills/refresh-baseline`) from an older garden is refused
with the same words. Skills a daemon already published are kept as published until the next
refresh and publish.

`serve` starts the daemon on `http://127.0.0.1:7701` (`--port` / `CREW_PORT` override) and serves
the bundled **wicked-studio** console same-origin — open the URL to launch and steer runs, answer
human gates, and browse projects and evidence. Durable state lives in `~/.wicked-crew/` (`--db`
overrides). Headless works too:

```bash
# launch a governed run over the API…
curl -X POST http://127.0.0.1:7701/api/v1/runs \
     -H 'content-type: application/json' \
     -d '{"problem": "Add input validation to the signup form", "workflow": "feature"}'

# …or without the console entirely
wicked-crew start --problem "Fix the flaky retry test" --workflow bug
```

Remove an unused repository registration with `DELETE /api/v1/repos/<id>`. Its checkout, graph
and worktrees stay on disk. Non-terminal runs and project membership block removal (409);
an older engine without repository removal answers 501.

**With only one CLI signed in**, a governed run cannot be evaluated or judged by a seat other than the
one that built it. Under the default (full) assurance the engine refuses a review on its builder's
seat and holds a gate whose judge has no distinct seat, so the run waits for a second CLI; the launch
answer says so (`assuranceNotice`). To proceed with one CLI, opt in explicitly:
`"reducedAssurance": true` on `POST /runs`, or `wicked-crew start --reduced-assurance`. The creator's
seat then evaluates its own work, and every receipt says `reduced`. crew never turns it on for you.
On a daemon that requires sign-in, only a person can send it.
On an engine with stand-ins (`GET /health` `capabilities.standIns`), a launch whose helpers can't check the job
answers `409 stand_in_choice` before anything is created. A person consents for this job with `"standIns": true`
(`wicked-crew start --stand-ins`), or for every job with the `standInReview: "always"` setting. A stand-in is a
fresh session of a helper on the job, labelled on the job, every gate, the delivery and the pull request, and never
counted as an independent review.

**Two seats of one CLI are one helper.** A named Studio seat, a configured second instance (`claude#2`) and a custom
seat that runs the same program directly are the same CLI under another name, so none of them reviews the others' work.
A full-assurance launch keeps one seat per CLI (the lead, when you name one). When `POST /runs` starts the job or asks the
stand-in question, `leftOut` lists the usable seats it dropped, with the reason. Crew compares CLIs, not accounts: it
does not count two accounts of one CLI as two helpers, and it cannot see that two different CLIs use one provider
account, so check that yourself before you rely on one to review the other.

**QE acceptance.** A run of a built-in workflow that makes application changes (`feature`, `bug`,
`migration`, `mcp-server`, `editor-plugin`) requires real functional QE acceptance: garden's three-agent `wicked-garden-qe accept`
pipeline, whose verdict lands in the QE ledger stamped with the run. Delivery is refused (`409
qe_acceptance_required`) unless the ledger holds a PASS attributed to the run. The engine decides at
the run's QE phase, from the run's actual diff, whether it is `required` or `waived`. A waiver needs
the impact score in its lowest band on every dimension (reach, complexity, novelty). The decision,
with its reason, is on the run, every gate receipt and the delivery. To skip it, say so with a
reason: `"skipQeAcceptance": {"reason": "…"}` on `POST /runs`, or
`wicked-crew start --skip-qe-acceptance "<reason>"`. It is labelled "QE acceptance skipped by
operator: <reason>" everywhere. To require it even when the score would waive it, send
`"forceQeAcceptance": true` (`--force-qe-acceptance`). crew never sends either for you.
On a daemon that requires sign-in, only a person can skip it.

### Start on login

A daemon started by hand dies with the machine. Register it as a per-user login service instead. The
service needs a durable install of crew, which the installer's global install (or `npm install -g
wicked-crew`) is and the npx cache is not:

```bash
wicked-crew serve --install-service        # add the serve options you want, e.g. --port 7702
wicked-crew status                         # the daemon's runs once it is up
wicked-crew serve --uninstall-service      # stop and remove it
```

- **macOS:** a LaunchAgent at `~/Library/LaunchAgents/com.wickedagile.wicked-crew.plist` (RunAtLoad,
  restart on failure with a 30-second throttle), loaded into your login session. After an upgrade restart it with
  `launchctl kickstart -k gui/$(id -u)/com.wickedagile.wicked-crew`.
- **Linux:** a systemd user unit at `~/.config/systemd/user/wicked-crew.service` (Restart=on-failure).
  After an upgrade restart it with `systemctl --user restart wicked-crew.service`.
  Run `loginctl enable-linger $USER` so it starts at boot without a login session.
- **Windows:** not automated; `--install-service` prints a Task Scheduler recipe.

These names are for the default port, 7701. Other ports have separate services: port 7702 uses
`com.wickedagile.wicked-crew.7702.plist` (label `com.wickedagile.wicked-crew.7702`),
`wicked-crew-7702.service`, or the Windows task `wicked-crew-7702`. Use that label or unit in the
restart commands, and pass `--port 7702` to install, uninstall, and status (or set `CREW_PORT`).

To hand off a daemon started in a terminal, stop its pid, wait until its port is free, then run
`wicked-crew serve --install-service` with the same port and options. Run `wicked-crew status`
with that port to check the service has started.

The service manager starts the daemon with an almost empty environment, so the install captures
`PATH`, `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CREW_PORT`, `GH_ACCOUNT` and every `WICKED_*`
variable from the shell that runs it. Run the install again after you change them.
`CLAUDE_CONFIG_DIR` matters: the daemon fences its workers away from a non-default Claude config
directory only when it knows that directory. Tokens (`GH_TOKEN` and any variable whose name carries
TOKEN, SECRET, PASS, KEY, CREDENTIAL, BEARER, COOKIE or SESSION) are never written into the unit file. The install names them, and the
deliver phase then pushes with `GH_ACCOUNT`'s own gh token (read from gh's keyring per command, whatever account gh has active), or with gh's login when `GH_ACCOUNT` is unset. The daemon logs to
`<state home>/daemon-stdout.log`. The install refuses while a hand-started daemon holds the port.

`wicked-crew status` with no daemon answering exits 1 with one line: start it with
`wicked-crew serve` (or `--install-service`), or, when the service is installed, read its log.

**Drain before an upgrade.** Send `POST /api/v1/maintenance` with `{"drain":true}`, then poll
`GET /api/v1/maintenance` until `idle` is true. The daemon refuses new launches, resumes and gate
answers that start work (503 `maintenance_drain`); rejects and power-pause Stop remain available.
`active` lists runs still planning, distributing or executing. Restart or upgrade once idle; drain
state is in memory and clears on restart. To cancel maintenance, post `{"drain":false}`.

The CLI surface is `wicked-crew serve|start|resume|gate|status|mcp|governance|qe|version` — `mcp` runs a
stdio MCP server (crew-as-a-tool for coding agents), `gate` answers a pending human gate from the
terminal, `governance replay <outbox>` drains governance events the engine could not store, `qe migrate --to-team` lands a machine's QE acceptance ledgers on the team database.

Governance evidence (conformance claims, phase transitions, rule lifecycle) lands in a store
beside the core db — `<core db>.governance/governance.db` (`--governance-db` /
`WICKED_CREW_GOVERNANCE_DB` override; an inherited `WICKED_ESTATE_DB` is honoured — the emit seam stores
to SQLite only, so a URL-form `WICKED_ESTATE_DB` such as `postgres://…` in your shell refuses boot until
`--governance-db` names a SQLite file). Events the
engine cannot store dead-letter to `<core db>.governance/emit-outbox.ndjson` by default — under the
state home, not your home directory (an explicit `WICKED_APPS_EMIT_DEADLETTER` is honoured);
`GET /api/v1/diagnostics` → `governance` counts them and raises a
`governance.deadletter` finding, and `wicked-crew governance replay <outbox>` puts them back.

The interactive document bridge (Vibe / Demo documents) is spawned on demand as
`npx wicked-interactive@^0.16.2` (0.16.2 streams a recording from a dot directory; 0.16.1 listens on loopback only; 0.16.0 keeps a demo cut's history and restores an earlier cut; 0.15.0 lands a chat-made draft only on the head it started from; 0.14.1 has the
demo import crew's demo runs use and the theme-source upload studio's Learn from a brand uses; 0.12.0 confined export asset reads to the document's own and approved
roots; earlier floors added the recorder browser preflight and the typed `RecorderError` frames crew relays); `WICKED_INTERACTIVE_SPEC` overrides the
**range** for an operator or a test rig (a semver range only — `^0.16.2`, `0.16.2`, `>=0.16.2 <1.0.0`; tags, paths and `pkg@range`
spellings are refused and the default is used), reported on the boot line, with a warning when the
override's floor is below the release crew needs.

## The idea

Spec-driven development promised rigor and delivered ceremony. wicked-crew goes for the **outcome
without the theater** — call it *intent-driven*: you state intent, and the orchestrator drives a
governed workflow to a verified result, harnessing the coding agents (and subscriptions) you already
pay for instead of replacing them.

- **You own the workflow; the agent owns the work.** The orchestrator sequences phases and holds the
  gates; the agent does the coding inside a phase.
- **Workflows are data.** `feature`, `bug` and `migration` ship built-in, beside `domain-extraction`,
  `mcp-server`, `editor-plugin`, `analyze` and others; new ones are drop-in JSON files, not code. (The
  engine — `wicked-core` — validates and drives them.)
- **Gates are real, and they say what they checked.** A gated transition resolves
  **deny-dominates** on the layers that actually ran — a deterministic floor, repo checks,
  policies, an evaluator seat that reads cold evidence only. A transition with none of them is
  disclosed as "approved by default, not verified", never dressed as a pass. That seat is distinct
  from the creator's; when none is, the run waits unless it was launched with reduced assurance.
- **Evidence, not assertion.** At a gate, "done" is re-derived from the evidence of the layers that
  ran, never claimed by the agent that did the work; a step with no gate passes labelled "approved
  by default, not verified".
- **Drive it your way.** Headless over CLI + REST/WS, or through the browser console.

## The governed lifecycle

**Power mode is the default.** A launch on a repository (`repoRef`) of a preset workflow (the
built-ins are presets) or a plan runs in power mode (the launch's `power`, else Settings →
`powerModeDefault`, on when unset). The plan drops its understand, test-plan and design steps
(unless a rule or the QE plan puts one back), and its `build` step runs as one long-lived
orchestrator session: one seat builds the whole change in checkpointed turns. A workflow whose
creator step is not `build` (such as `domain-extraction`) gets no orchestrator; its other steps
dispatch as they would phased. The PA's scope step sizes the rigor at intake, where garden's QE risk
assessor and test strategist can only raise the engine's own band, and the engine re-scores the
actual diff at each checkpoint. The hand-off then runs the evaluator steps that rigor calls for
(review on a distinct seat, security review at the highest band, QE acceptance when required) and
the build's own floor. An evaluator's NOT-PASS, or a red floor check, goes back to the same
orchestrator for up to three hand-off attempts in all, and then the run asks you; a floor check that
timed out, or whose failure the base shares and the floor cannot set aside, asks you at once. A
power run skips the run-level plan approval, though a high-risk plan, or a revision that turns
high-risk, still asks you first. Gates the workflow itself authors still pause (feature's
adversarial-review confirmation, migration's cutover, an install's consent), and delivery waits at
its own deliver gate unless the launch asked for `deliverGate: "auto"` (refused for a workflow that
requires QE acceptance unless the launch or the daemon's setting skips it). Any other launch, or an
engine without power mode, runs **phased**, and the launch answer says so.

`GET /api/v1/runs` and `GET /api/v1/runs/:id` include `session.person_needed: { liveness: 'waiting_on_you', reason }` at a paused Power checkpoint, matching `/system`; the field is absent otherwise and the run's status stays unchanged.

A person can snooze a Needs-you item for up to a week: `PUT /api/v1/desk/snoozes/:key` with `{"until": "<ISO time>", "severity": <rank>}`. The daemon ends the snooze at that time. An item on `/system`'s ranked list that a person may snooze (one run's own open gate or question) carries `snooze: {key, rank}`. A snooze on that key, sent with that rank, takes the item out of `attention[]` and the level into `snoozed[]` until it ends or the item's rank goes above the one stored; a gate asked again is a new key. Any other key is the skin's own: the daemon only keeps it, and bringing that item back sooner when it gets worse is the skin's job. `GET /api/v1/desk/snoozes` lists the snoozes in force, and `DELETE` ends one early. Each snooze and early end is written to the audit trail before the answer, so a snooze survives a restart. A write that fails returns a 500 `desk_snooze_unsaved` and changes nothing. Only a human operator can snooze an item or end a snooze; an agent cannot hide a need.

Phased, one run token moves through the workflow's phases with a gate between every one — e.g. for
`feature`:

```
clarify → design → build → adversarial-review → test → review
   │gate     │gate    │gate         │gate          │gate    │gate
```

By default every phase's worker follows garden's role-keyed base skill (`wicked-garden-governed-worker`;
settings or the workflow definition can override or disable it), read from an immutable skills
snapshot generation handed to each worker spawn, so control is consistent instead of an ad-hoc
prompt every run. A phase runs a task-specific skill only when its definition names one (`skill_ref`): the
built-in `domain-extraction` and `mcp-server` workflows do; `feature`, `bug` and `migration` rely on
the base skill. Phases, gates, roles, and any phase skill are all **data** on the workflow definition.

## Requirements, learnings and voice

**Requirements: the domain model a person asks for.** The `domain-extraction` workflow maps what a
person says it should cover: a program, a job or a feature (the launch's `domainScope`). Before it
starts, `POST /api/v1/runs/preview` with that scope answers its scope card: the code the words
matched, the files and targets in scope, and where that code is reached from. The run has two steps:
garden reads the scoped code and a writer states its rules, each statement checked by a second
helper against the lines it cites; then `wicked-core domain-graph` builds the domain model (schema
1.2.0) into the repository's estate store. Nothing is written into the checkout. There is no minimum
share to reach and no pages to map: what the check could not confirm becomes a follow-up, and
`POST /api/v1/repos/:id/requirements/rulings` takes a person's Confirm or Reject (with a note), which
the next run reads. `GET /api/v1/repos/:id/requirements` carries the `model` (statements, rule groups,
follow-ups, targets and their accounting). A graph built before v3 still lists, with `coverage` (`realPct`, real,
placeholders, unmapped) and `graphBuild` (whether the listed build is behind the
header: its counts differ, or its rows' verdicts do not add up to them). Each item carries its
`placeholder` flag, `uncounted` when the share does not count it (a TypeScript shape, outside
product code, or no longer indexed), and `corroboration` (validated by independent sources, or
unconfirmed and why; `null` on an uncounted row or a graph built before the field); the page's
`uncounted` totals say why the list holds more rows than the header. The list opens on real
requirements, then placeholders, then uncounted rows, then config and data. A repository with no
graph yet answers a 200 with `code: "notGenerated"` in place of the page (older daemons sent it as a 404),
naming the workflow to run; a 404 means only that the repository is not registered.

**Every run proposes what it learned.** At its checkpoints, a test that failed and then passed on
its identical retry, or a check its sandbox could not start, is proposed at once, worded from the
record. The rest (your rulings with their reasons, standing steers, a reviewer's findings) goes at
the end to one seat that neither led nor built the run, which keeps at most five; with no such seat,
nothing is filed from the evidence (the run's record keeps it). Each learning is a `memory` proposal attributed to the run (and faceted by repo, project and,
when it is about one, seat); nothing is stored until a person approves it. A distil that finds
nothing records "none found" instead of waiting on you. `GET /api/v1/runs/:id/learnings` answers a
run's count; `WICKED_CREW_RUN_LEARNINGS=off|extract|distill` (default `distill`) turns it down.

**Voice (optional).** Studio's voice mode posts speech to `POST /api/v1/voice/transcribe`, which
hands it to [whisper.cpp](https://github.com/ggml-org/whisper.cpp) on this machine: `whisper-cli` on
PATH, or `WICKED_CREW_WHISPER_BIN` (on macOS, `brew install whisper-cpp`). Crew does not install it; `GET /api/v1/voice/status` names the
install command for your platform. The model (`ggml-base.en.bin`, 142 MiB) is downloaded only when you
consent, and the audio is held in memory for that one call: never written to disk, never kept with a
run.

## Apps and data sources *(crew 0.17.0)*

**Data sources.** crew's one registry holds the things your work reads from: Postgres, MySQL, uploaded
files (CSV, XLSX or `.sqlite`, each kept as a SQLite snapshot), GraphQL, REST and MCP servers, issue
trackers, and crew itself. **Test connection** reconnects with the saved credentials and says how long it
took, the TLS state and, for a native Postgres source, whether the login is read-only. **Ask a question of this data** (SQL
sources) has one agent draft one read query from the structure alone. crew checks it, nothing runs until you click
Run, and the rows (at most 50) go to you only. **Allow writes** is a per-source switch for Postgres, off by
default and a person's only: with it on, an app's row write can be granted. crew's connections go through
one dialer that reaches private addresses only in a range you confirmed (a local MCP server's own
connections are its own). The registry stores only a reference
to each secret (a keychain entry or an environment variable), and no reply carries its value.

**Apps.** An app is a dashboard or a small tool over your sources, kept as its own git repository. You
build it by chat: each message is one governed `apps-turn` job (build, crew's check, review by a different
agent), and a chat's change lands as a version only after that review. Every SQL query is checked by the
read policy before it reaches the source, and runs read-only with a 10 s deadline. crew keeps each app's
versions, with undo and redo; studio draws the app and can show up to four apps' live numbers on its Report
page.

**What agents can read.** Agents reach a live database only through the **data gate** (a REST or MCP
server's tools reach them as MCP tools, under your MCP approvals and policies), and each database source
has three switches that only a person sets: **see** its structure (on by default), **query** its rows (off by
default; Postgres only in this release; the rows go to the agent's model provider) and the **projects**
whose jobs and chats may use it (none by default). Structure comes from crew's stored catalog and never
dials the source. A read must be one `SELECT` (or `WITH … SELECT`) that passes the read policy, runs in a
read-only session with a 10 s deadline, and returns at most 200 rows, 64 KB of rows and 2,000 characters
a cell. Errors are a class and a SQLSTATE, never the source's words. Every answer is marked as untrusted
data and cited `src:<source>@<time>#<hash>`, and a job's gates and delivery say which sources its agents
read. Each database's structure is also projected, value-free, into wicked-estate's knowledge store, so
recall finds tables beside code, only for projects allowed to see them.

**Trackers.** Connect each tracker by its vendor's own sign-in, not a token you build by hand: GitLab
through glab's sign-in (`glab auth login --hostname <host> --web --setup-git-credential-helper`, the one GitLab
connection, which delivery uses too), GitHub Issues through the GitHub CLI's login, Jira through Atlassian's own sign-in (an
Atlassian API token stays as the fallback). Then link trackers (a GitHub repository's issues, a GitLab project, a Jira project) to studio projects, to
repositories, or both. A repository's access check (`GET /repos/:id/access-check`) reads, live and without writing, whether its GitHub or GitLab
sign-in can read issues, read the repository, push a branch and open a pull or merge request, in the forge's own words. A job or chat in a project sees its project's trackers plus its repositories'
trackers, under the source's switches, and every tracker call is held to that set. You can start a job from
an issue, the delivery names the issues it closes in each tracker's own form, and at delivery crew can
comment on an issue or move it, only after you confirm the card it shows. The trackers crew links are GitHub
Issues, GitLab issues, Jira and Azure Boards.

The details, limits and routes are in [docs/data-sources.md](docs/data-sources.md); who may change what is
in [docs/auth.md](docs/auth.md#non-human-actors).

## Gates: generated, grounded, dual validators *(built — `wicked-core`, DES-EXEC-001 rev0.4)*

> **Built + live-verified** in the [`wicked-core`](https://github.com/mikeparcewski/wicked-core) engine: a test-strategy skill authors
> a grounded deterministic check (`provision-validator`), a human/council approves it (`approve-validator`,
> distinct content-hash pin), and the gate re-verifies that pinned script against the worktree
> (deny-dominates, no LLM at gate time) alongside an independent agent judge that can reject but never
> lone-approve. The security controls (approval gate, fail-closed parse, denylist) survived a 14-finding
> adversarial review. **Caveat:** the shipped feature/bug/migration workflows pin only the built-in
> **evidence floor** (`e2e7af1db9e48454` — "the run left a change in its worktree"; it proves a change
> exists, not that the change is correct) on their code-writing and verifying phases. On those phases
> the engine also runs the **repo checks floor**: the repository's own typecheck, lint and tests. They
> come from the base commit's build guide (`.wicked/build-guide.json`) for the directories it covers
> (a stale guide runs its checks and the detected ones together), else from `.wicked/checks.json` and
> what `package.json` or `Cargo.toml` declare. A failing check (other than the dependency install and
> the formatter) is compared with the same check on the run's base, so a new failure is told apart
> from one the base already had. Phases without a pin engage the full gate only once an operator
> authors, approves, and pins a task-specific validator into the def.

The deterministic gate check is not a generic precanned assertion. A **test-strategy agent authors a
grounded validation script** for that specific phase/task — stored as the phase's **evidence
evaluator**, versioned and approved; when the spec changes the script is regenerated and re-approved, so
validation always tracks the spec. The evaluator is a **complementary pair**:

- a **deterministic** validator (structural/factual: files, config keys, doc sections, code shape,
  patterns — auditable, cheap), and
- an **agent-based** validator (semantic judgment: does this meet the *intent*?).

*(As built, the agent validator runs under a **distinct council seat** — identity-distinct from both
the deterministic-validator author and the work author, by resolved binary. When the roster has no
such seat the judge is **skipped**, never self-graded: the gate then decides on its deterministic floor
alone and the verdict says so (`agentVerdict: skipped`, `judgeDistinct: false`; studio renders it as
"no distinct judge reviewed this verdict (floor only)"). An adversarial review caught an early
self-grade hole here — the judge excluded the wrong author — since fixed and dispatch-proven.)*

Combined so that **Approve requires the deterministic piece to PASS; the agent piece can REJECT but is
never the sole approver** — a model may fail a gate, never solely approve one. The converse also
holds: with the judge skipped, a deterministic PASS approves on its own, so a floor-only approval is
only as strong as that floor.

**Trust model, named honestly:** diverse-seat agent consensus, on a deterministic structural floor, with
human escalation above a threshold. A green run means "diverse seats + the escalation policy agreed,"
not "proven."

## Acceptance: the QE gate *(crew 0.6.0, Phase 6a)*

Distinct from the per-phase gates above — which govern the RUN — the **acceptance gate** governs
**delivery**: when a run's contract requires QE acceptance (see *QE acceptance* above), delivery is
refused (`409 qe_acceptance_required`) until the ledger holds a PASS attributed to the run (crew
0.9.0). It can be waived by the run's own lowest-band score, skipped with a reason, or turned off
per daemon in Settings, and each of those is labelled. The read itself is computed on `GET`. It answers a different question: *does the QE evidence ledger accept the work this run did to its repo?* This is
the machine gate absorbed from the retired wicked-testing product, and it lives on the daemon: <!-- historical -->

```
GET /api/v1/runs/:id/acceptance        (?qeRun=<id> pins the read to one QE run's newest verdict)
```

A workflow declares its acceptance requirement through its phases: any phase carrying
`verified_evidence: true` requires "done" to be re-derived from evidence. Crew resolves that
requirement from the repo's **QE evidence ledger** — a [wicked-ledger](https://www.npmjs.com/package/wicked-ledger)
store at `<repo>/.wicked-qe/` written by wicked-garden's QE skills (legacy `<repo>/.wicked-testing/`
ledgers are still read; `WICKED_QE_LEDGER_DIR` overrides) — **deny-dominates** throughout:

- `PASS` → satisfied. **Nothing else is.**
- `FAIL`, `CONDITIONAL`, `PARTIAL`, `INCONCLUSIVE`, a missing ledger, a missing verdict, an
  unreadable ledger → each **denies with its own named reason**. No evidence is never a pass, and a
  conditional approval's conditions are unmet work — the assessment stays a deny until a clean
  `PASS` is recorded. A run can therefore read completed (even delivered) while its acceptance
  answer is a deny; read both before you merge.

The route always answers 200 for a known run: "no ledger", "no verdict", and "FAIL" are real answers
about the gate, not errors in the request. It sits beside `GET /runs/:id/evidence` deliberately —
evidence is what the *run* recorded about itself; acceptance is what the *QE pipeline* recorded
about the repo the run worked on. Two systems of record, two routes. The route reads the ledger on
demand; it needs no bus.

### Conformance, beside the QE verdict *(crew 0.8, AW-14)*

The same acceptance body carries a **`conformance` section** — the governance half of "is it done?",
so a wiki-rule violation appears on the page humans actually look at instead of only on the
standalone `/governance/claims` wire:

- **Run-scoped claims, cited.** The run's own governance decisions (scope
  `wicked-agent/<runId>/…`), each `conform:` obligation parsed back to the conformance rule it
  cites (severity, rule id, statement — the ruleset the output had to meet). Denials name their
  rules; advisory boundary-*read* denies are counted separately and never deny the run.
- **`enforcement`** — what the run's durable event log says about whether governance was actually
  in force: `enforced` | `unenforced` | `ungoverned` | `unverifiable`.
- **`guardrailed`** — the one deny-dominates headline. True ONLY when the claims wire was readable,
  no non-advisory denial stands, AND enforcement was positively verified. An unenforced,
  ungoverned, or unverifiable run is **never** reported guardrailed.

**Coverage boundary, stated plainly:** in a seat container the floor bounds every seat's effects
(only the worktree is mounted; the model gateway is its only egress). Deterministic per-tool-call
input governance is claude's gate hook; other seats get no per-tool-call check yet (the container
floor's pause-and-ask will replace it; not built), and on the interim host floor a governed unit on
such a seat is refused. A governed unit on any other seat is reported `unenforced` and gets
**phase-boundary coverage only**: the in-process output gate and the deliverable floor evaluate the
unit's *output* after the fact, advisory relative to mid-flight tool-call blocking. "Guardrailed"
is a verified claim about governed units with per-tool-call checks, not a blanket property of every
run. (The earlier ACP-era admission is in the CHANGELOG.)

## Event-driven, with sidecars *(built substrate — DES-EXEC-001 §2/§4.2)*

Components publish and subscribe; they don't call each other. Standard event types (`wicked.*`) mean you
can attach **sidecars** — audit, extra processing, skill provisioning/refresh — to any workflow without
touching it.

> **Built:** the `wicked-core` engine has a Rust↔`wicked-bus` bridge (`src/bus.rs`) — it emits/polls the
> real wicked-bus SQLite log and turns `wicked.crew.run.requested` into a launch (cross-language round-trip
> verified, at-least-once with retry). The reducer + skill-provisioner **sidecars** (poll-loops with
> idempotent, correlation-aware handlers) run on it (`wicked-bus/examples/crew-sidecars`, smoke-verified).
> Wiring the bridge into the studio's browser feed is a follow-up.

## Third-party CLI terms of service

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

## Crew is the control plane; the studio is its own product

Since the #98 carve, the studio SPA lives in its own repo —
[**wicked-studio**](https://github.com/mikeparcewski/wicked-studio), the coder-facing skin of the
experience plane. Crew keeps the control-plane function: the daemon, the `/api/v1` REST surface,
the `/ws` CoreEvent stream, and the wicked-core engine underneath. The two share exactly one
thing: the published wire contract (`packages/crew-api-types`, npm: `wicked-crew-api-types`),
which studio consumes as a normal dependency. No source coupling in either direction.

Crew still ships a default skin. `packages/crew` declares `wicked-studio` as a devDependency
whose package carries only its built `dist/`; the release build copies that artifact into the
daemon's serving tree, so `wicked-crew serve` keeps the one-command local UX.

## A project is a context: one code graph over all its repos *(crew 0.7.0)*

Real work spans repos. A change in an engine lands in the daemon that embeds it and the console
that renders it, and an agent that can only see one of them answers "not found" about the other two
— confidently, because a per-repo graph has no way to know it was asked about something outside
itself.

Attach repos to a project as `crew.repo` members and build one **co-located** wicked-estate graph
over all of them:

```bash
curl -X POST localhost:7701/api/v1/projects/$PID/members \
     -H 'content-type: application/json' -d '{"kind":"crew.repo","ref":"wicked-studio"}'
curl -X POST localhost:7701/api/v1/projects/$PID/graph/refresh   # indexes each member, once
```

| route | answers |
|---|---|
| `GET /api/v1/projects/:id/graph` | what the graph holds, and for anything missing: why, and the remedy |
| `GET /api/v1/projects/:id/graph/search?name=` | symbol resolution across every member repo |
| `GET /api/v1/projects/:id/graph/blast-radius?name=` | dependents across every member repo |
| `POST /api/v1/projects/:id/graph/refresh` | (re)index members — never happens implicitly at launch |

Every hit is attributed to the repo it came from, and results span languages: one query for
`register` over studio + crew + core returns TypeScript and Rust hits together, counted per repo.

**Co-located is not linked.** Each repo is indexed under its own label and edges do **not** resolve
across repos — `studio → wicked-crew-api-types → crew` does not traverse. What you get is per-repo
results gathered into one answer with the repo named on every hit, which is genuinely useful
("who calls `record`, anywhere in this project") and is not a cross-repo dependency trace. Every
response says so in a `linkage: "co-located"` field and a `note`, so a consumer cannot mistake one
for the other.

**Runs bind to it, and say when they don't.** A run filed into a project is handed the project graph
instead of its own repo's, and the decision is recorded either way — "this run sees the project" and
"this run sees one repo, because X" are both facts about what the run could observe, and the second
is the one you need when a worker reports a sibling repo does not exist:

```
run 909db7fb: bound to the project graph as 'wicked-studio'.
run 0df7fb33: repo 'wicked-garden' is not a member of this project, so the project graph does
              not describe it; this run uses the repo's own code graph. Attach it on the project's
              Repositories tab and refresh the graph to widen future runs.
```

A refresh is `wicked-estate index` per member, each bounded by that member's **index budget**:
`max(120 s, files × 0.30 s) × 1.15`, sized by wicked-core from the files `git ls-files` lists (#1481; the
refresh's budget is the sum over its members). That can be long, so a refresh is never implicit: a launch that
silently indexed N repos would block the response for as long as the slowest one takes. A missing or stale graph
degrades the run to the per-repo graph and says so.

Requires `wicked-estate` ≥ 0.14.6 (the release that added `--repo` co-location) and `wicked-core-ts` ≥ 0.15.36 (the
index budget).
Both are capability-probed before anything is indexed: an older estate accepts `--repo`, **ignores
it**, and exits 0, which would silently produce a database holding only the last repo indexed.

## Building from source: two build modes

| mode | command | what you get |
|---|---|---|
| **default (dev)** | `npm run -w packages/crew build` | plain `tsc` — the daemon only. Without a bundle at `dist/studio` it serves **headless API + WS** and logs that it is doing so. |
| **release-shaped** | `npm run -w packages/crew build:with-studio` (or `npm run build:with-studio` at the root) | `tsc` + `scripts/bundle-studio.mjs`, which copies the installed `wicked-studio` package's `dist/` → `packages/crew/dist/studio/` — the daemon then serves the SPA same-origin, exactly what the published npm tarball ships (`files: ["dist"]`). |

CI and the release workflow run `build:with-studio`, so **npm consumers still get the studio UI
inside `wicked-crew`** — the carve changes where the UI lives and the dependency direction
(control plane ships a dist artifact), not the shipped experience.

To work on the studio, clone [wicked-studio](https://github.com/mikeparcewski/wicked-studio) and
run its dev server against a local daemon (vite on :4200 → `VITE_API_HOST=127.0.0.1:7701`,
CORS-allowed for any loopback origin). Its `e2e/studio_standalone_test.py` is the scripted proof
of the standalone mode, driven against this repo's built daemon.

Shared types live in `packages/crew-api-types` — a types-only (zero-runtime) workspace package
defining every `/api/v1` + `/ws` wire shape, published to npm as `wicked-crew-api-types` and
versioned independently of the daemon. The daemon's route layer imports the workspace copy and
studio pins the published contract; `packages/crew/tests/wire-contract.test.ts` fails the
typecheck if the daemon's responses ever stop satisfying it.

## Changelog entries

Every PR adds one `changelog.d/<slug>.md` fragment (`category: fixed`, then the text) and never edits
`CHANGELOG.md`, so PRs do not conflict on it. Docs-only and bot PRs are exempt; see
[`changelog.d/README.md`](changelog.d/README.md). The train's version PR runs `npm run changelog:assemble -- <version>`
before `npm run stamp:api-types -- <version>`.

## Where things are

- `.product/` — requirements and design notes (REQ-*, DES-*). Gitignored and in no commit, so a fresh
  clone has none; a `.product/…` path cited in a source comment may not exist where you read it.
- `docs/` — operator docs: [data sources](docs/data-sources.md), [auth](docs/auth.md),
  [seats](docs/seats.md), [campaign budgets](docs/campaign-budgets.md).
- **The execution engine is [`wicked-core`](https://github.com/mikeparcewski/wicked-core)** — the
  single-writer runtime that owns the workflow-as-data model, data-driven planning, skills-driven
  invocation, and the gate ladder. Its `README.md` and `DESIGN.md` describe the engine.
- `site/` — the wicked-crew site (wc.wickedagile.com).

## Status

Active build. **Built + verified in `wicked-core`** (each layer adversarially reviewed): workflows-as-data
→ data-driven planning → per-phase gate + role/artifact-passing → skills-driven invocation → the
dual-validator gate (author→approve→pin→re-verify) → the validator vault → the Rust↔wicked-bus bridge →
the napi bridge ([`wicked-core-ts`](https://github.com/mikeparcewski/wicked-core/tree/main/crates/wicked-core-ts),
a crate inside the wicked-core repo, published to npm — this daemon embeds the engine through it, at the
range `packages/crew/package.json` pins). Remaining: an OS sandbox around validator execution (today's containment is a
denylist-screened parse + minimal env — defense-in-depth, not a hermetic sandbox), and (honestly) the
shipped workflows pin only the built-in evidence floor on their verification phases — the full
authored-validator gate engages per phase only once an operator pins one. See `wicked-core/README.md`
for the per-layer status.
