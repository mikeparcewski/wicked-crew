---
name: wicked-crew
description: |
  Use the wicked-crew CLI to start, follow and resume jobs, inspect evidence and handle decisions. Check the actual reviewer and any recorded exceptions before claiming independent review.
  Use when: the user wants to put a feature, bug fix, or migration through governed execution — "run this through crew", "kick this off as a crew run", "have crew do this", "governed run"; check the state or progress of a run — "what's crew doing", "is the run done", "show crew status", "poll the run"; approve, reject, or amend a crew gate — "approve the gate", "reject that step", "the gate is waiting on me", "steer the run"; or resume an interrupted or paused session — "pick the run back up", "resume that crew session".
---

# wicked-crew

`wicked-crew` is a governed execution platform: intent in, gated work out — each gate reports
what it checked. It runs the
coding-agent CLIs you already use as governed workers through durable, multi-agent
workflows with recorded checks and decisions.

This skill uses the `wicked-crew` CLI on the service host. Native Windows cannot run
container workers or governed jobs requiring repository checks. On WSL2 keep the repository
inside the distribution.
Prefer these CLI verbs; drop to raw REST (§6) only for inspection the verbs don't cover.

## Keep approval separate from work you drove

If you launched, drove, or steered a run, you are its **creator**. A creator must **never
approve that run's own gates.** Show the evidence to the person responsible for the
work. Leave the decision to them or an authorized, uninvolved reviewer. An amendment
alone also approves the gate.

This is a rule for using this skill. Crew allows an agent with `operator` trust to answer
ordinary gates, including a delivery gate. Check the recorded actor before describing a
decision as a person's approval.

## 1. Preflight — is crew installed and is the daemon up?

Check the intended local service before launching work.

```
wicked-crew status
```

- **"command not found" / "not recognized"** → the binary isn't on `PATH`. Tell the user to
  install it by running the **wicked installer**, then stop. Do not try to fabricate a path.
- **Connection refused** → check the intended service and port before starting a daemon (§2).
- **401 or 403** → stop and check sign-in or permissions. Do not start a replacement daemon,
  disable authentication or use another person’s credentials.
- **Successful JSON response** → reuse the running daemon. Read health warnings on stderr.

**Endpoint and sign-in.** Use the local client on the Crew host. The default is
`127.0.0.1:7701`. Select the intended port with `--port <n>` or `CREW_PORT`.
The daemon can be configured for shared access. Do not expose it from this skill.
Team mode and `WICKED_CREW_AUTH=required` require authentication. The CLI reads the client
bearer from `WICKED_CREW_TOKEN`. Use the operator’s approved secret handling. Never ask for
the token in chat, print it or include it in a prompt.

## 2. Launch a governed run

`wicked-crew start` hosts its **own** daemon in-process **and** launches the run in one shot,
so you normally do not need a separate `serve`. Because it hosts the daemon, it is a
long-lived process — **run it as a background / detached process** and keep it alive until the
run reaches a terminal state, or `status`/`gate` will have nothing to talk to.

```
wicked-crew start --problem "<the intent, in plain language>" [--session <id>] [--human-confirm none|all|before:<ord>]
```

- `--problem` (required in practice) — the goal/bug/migration to execute.
- `--session <id>` — reuse a stable id so you can `resume` later; omit to get a random one.
- `--human-confirm` requests confirmation for each unit (`all`), before one ordinal
  (`before:<ord>`), or no extra confirmations (`none`). Use `none` only with explicit
  authorization. Required gates can still pause a run.

**Read the readiness line.** On startup the process prints one machine-readable line to
**stdout**:

```
WICKED_CREW_READY {"mode":"start","port":7701,"db":"…","run":"<run-id>","startupMs":…}
```

Capture stdout, find the `WICKED_CREW_READY ` prefix, and `JSON.parse` the remainder. Keep the
`run` (run id) and `port` — every later verb needs them.

**Standalone-daemon alternative.** If you instead want a persistent daemon with no run bound
to it (e.g. to service the desktop UI or drive multiple runs over REST), background
`wicked-crew serve` and launch runs via `POST /api/v1/runs` (§6). Do **not** also run
`wicked-crew start` against a port a `serve` daemon already holds — `start` binds its own
listener and will fail with `EADDRINUSE`.

## 3. Observe — poll until a gate or a terminal state

```
wicked-crew status --run <run-id> [--port <n>]
```

Read `run.session.status` in the JSON response. Poll on a modest interval. Watch for

- `awaiting_human` → a gate is pending. Go to §4 (surface it to the human — do not self-approve).
- a terminal state (completed / failed / cancelled) → stop polling and report the outcome.

Omit `--run` to read the `runs` array. It lists visible, unarchived runs by default.

## 4. Inspect and relay a gate decision

When status shows `awaiting_human`, first **pull the evidence and show it to the human**: the
gate detail (`GET /api/v1/runs/:id/gate`, §6) plus the relevant unit output
(`…/units/:ord/output`). Present what the run did and what it's asking to do next.

Check the current gate’s available actions. Some decisions require a human operator or a
specific plan version. If the CLI cannot express the required answer, have an authorized
person use Studio. On a stale or refused decision, stop and read the gate again.

For an ordinary gate, relay only an authorized decision that respects the creator rule above.

```
wicked-crew gate --run <run-id> [--reject] [--amend "<steering text>"] [--port <n>]
```

- default (no `--reject`) = **approve**. Per the hard rule, only pass this on behalf of a human
  who authorized it — never for work you drove.
- `--reject` declines the gate and can cancel the run.
- **`--amend` alone sends approval with a note.** It is not a request for changes.
  If you drove the run, never use it to steer your own gate. Show the proposed correction
  to the independent decision-maker instead.

## 5. Resume an interrupted session

```
wicked-crew resume --session <session-id> [--port <n>]
```

Like `start`, this re-hosts the daemon in-process, so **background it** and keep it alive. It
prints a `WICKED_CREW_READY` line (`mode":"resume"`) carrying the `run` and current `status`.

## 6. Escalation — richer inspection over REST

The verbs cover the common path; for deeper inspection talk to the daemon's REST API directly.
Use only the local base URL `http://127.0.0.1:<port>/api/v1` for this skill. Use an authorized
client that handles bearer authentication when required (§1). Keep tokens out of URLs and logs.

- `GET /runs` — visible, unarchived runs by default. `GET /runs/:id` — one visible run.
- `GET /runs/:id/units/:ord/output` — a single work unit's captured transcript / terminal
  output (`:ord` is the unit ordinal).
- `GET /runs/:id/gate` — the pending gate's detail (evidence to show the human before §4).
- `POST /runs/:id/gate` `{ "approve": bool, "amend"?: string }` — what `wicked-crew gate` wraps.
- `POST /runs` — launch a run against a standalone `serve` daemon (see §2 alternative).
- Live streams: WebSocket at `/ws` (event bus) and the per-terminal sockets for real-time
  unit output.

## Out of scope for this skill

- **No MCP server.** crew is driven through its CLI and REST here; this skill does not stand up
  or register an MCP surface.
- **No hooks.** This skill installs no lifecycle hooks and expects none.
