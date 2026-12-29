# Sign in, share work and choose who can act

A Crew account identifies the person or program calling the service. A
[seat](seats.md) runs an agent on a step. Signing in to a coding CLI doesn't
give a teammate a Crew identity. A job's reviewer, the operator approving a
delivery and the account that pushes to a code host can all be different.

| Setting | Who answers ordinary requests | Storage |
|---|---|---|
| Default local service | One implicit human admin named `local`. Keep it on loopback for trusted solo use. | Local job database and local governance by default. |
| `WICKED_CREW_AUTH=required` | A caller authenticated by bearer token. Use a different actor ID for each person or program. | Enables identity without moving data. |
| `WICKED_RUNTIME=team` | Requires authentication even if `WICKED_CREW_AUTH=off`. | The [job database stays local](architecture.md#what-survives-a-restart). Additional stores can use Postgres as [described below](#which-records-the-team-shares). |

## Give a teammate access

1. As the service user, [create the first administrator](../README.md#start-with-a-named-account)
   and start the daemon with authentication required. The normal listener is
   `http://127.0.0.1:7701`.
2. Create a separate token for each teammate. Use `observer` to follow shared
   jobs. Grant `operator` only to people or programs you trust with this machine.
   Use `admin` for managing settings, identities and governance. The CLI defaults
   to admin, so name the trust level explicitly.
3. Give the recipient the token privately when it is first shown. In Studio use
   the sign-in prompt. For the CLI, set `WICKED_CREW_TOKEN` in the client shell.
   Check `GET /api/v1/whoami` before acting. A token label helps identify the
   token. The actor ID determines whose activity Crew records.
4. Confirm which jobs and conversations the account can see. With sign-in
   required, chat history and its internal answer jobs belong to the opener in
   the API. A team job started from that conversation can be visible to others.
   Check its brief, documents and context before you start it. Treat the service
   user and anyone with access to that account as trusted.

For example, run this as the service user for a teammate who only needs to
follow shared work. Replace the sample ID. Save the result privately.

```sh
wicked-crew token create --label "Project observer" --actor jo --kind human --trust observer
```

To let a program follow jobs, issue a separate `--kind agent --trust observer`
token. An agent with `operator` trust can start work, grant MCP approvals and
answer ordinary decisions, including a delivery gate. The person who requested
a change may also approve its delivery. Keep any required second-person merge
review on your code host. A worker's short-lived unit capability is separate
from an operator token.

## Reaching the daemon from another machine (`--host`)

**Pick how your team connects.** The daemon binds to `127.0.0.1` by default. For a shared
service, require authentication and give each teammate a separate identity. Keep the local
cluster and Crew on the service host. A project groups work and does not restrict access.

- **SSH tunnel.** Keep the default bind and forward a port on the browser computer’s loopback
  interface to the daemon’s loopback address. Use the local URL in the browser.
- **HTTPS.** Put a reverse proxy in front of Crew. Forward HTTP requests and the `/ws`
  WebSocket upgrade. If the proxy runs on the service host it can use the default bind.

For example, for a service running on its normal loopback address, a teammate
with authorized SSH access can run this on the computer with the browser.
Replace `user@crew-host` with the SSH destination.

```sh
ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:17701:127.0.0.1:7701 user@crew-host
```

If the forward fails, stop and choose a free local port. Keep the connection
open and visit <http://127.0.0.1:17701> on the browser computer. Sign in with
your Crew identity. If you also have the CLI on that computer, export
`WICKED_CREW_TOKEN` in a second terminal and run `wicked-crew status --port 17701`.
Use the same local port for [the identity check](running-jobs.md#check-that-you-are-talking-to-the-right-service).
The tunnel forwards Studio and its API. Agent login callbacks and repository
access stay on the service host.

If the team uses HTTPS instead, use its authenticated site address and
forward the [WebSocket routes](#websockets) as well as regular requests.

When you need a network listener, use `wicked-crew serve --host 0.0.0.0` or `--host ::`.
These bind on every interface. Write the address after a space. Crew refuses the
`--host=0.0.0.0` spelling. No environment variable enables the wildcard bind.

The service refuses a bind to a single network interface. Its own local
clients and installation workers need `127.0.0.1`. Restrict access to a
wildcard listener with a firewall. Before it will start, Crew needs both
of the following.

1. Require authentication with `WICKED_CREW_AUTH=required` or `WICKED_RUNTIME=team`.
2. Register a static bearer token using `wicked-crew token create` or the
   token API. The startup check still requires one with an identity provider.

The daemon serves plain HTTP. Use HTTPS or an SSH tunnel for network access. Opening Studio over plain
HTTP on a remote address can load the interface but prevent chat from starting. Creating
a chat uses [crypto.randomUUID](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID),
which requires a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts).
HTTPS and a loopback URL on the browser’s own computer meet that requirement.
Crew prints a warning on every network bind.

Keep the listener and any proxy that supplies credentials inside the trusted
boundary. Studio assets and CORS preflights are public. Some routes use a worker,
frame or installation capability in place of an operator bearer. See
[CORS pairing](#cors-pairing) and [WebSockets](#websockets) before configuring a
separate browser origin. Use the [token API](#workload-tokens) for immediate
revocation.

## Authentication and Estate stores

### Which records the team shares

One service is the simplest way to share a queue and follow team jobs. Its
`--db` accepts a local file or `:memory:`. It refuses database URLs.
Two independent installations don't pool active jobs. For a handoff, start a
[new job against an existing pull request](running-jobs.md#continue-a-pull-request-on-another-machine)
or provide the deliverable and context you want the next team to use.

| Records | How Crew chooses their store |
|---|---|
| Runs, pending gates and job history | Local to the daemon. The default file is `~/.wicked-crew/core.db`. |
| Governance claims, transitions and rule history | `--governance-db`, then `WICKED_CREW_GOVERNANCE_DB`, then `WICKED_ESTATE_DB`. Without a pin, team mode with a usable `WICKED_STORE_URL` and capable engine chooses a Postgres governance schema. Otherwise the default is `<core db>.governance/governance.db`. Outside team mode a `postgres://` value in any of these, also one inherited through `WICKED_ESTATE_DB`, stops startup. Check startup warnings for a local fallback. |
| Audit, decisions and broker records | A compatible team installation can also copy these into the team store. Check the startup report and `wicked-crew audit ship --dry-run`. |
| Approved memories | `WICKED_MEMORY_DB` selects an explicit store. With the default state home, the fallback is `$WICKED_HOME/memory.db` or `~/.wicked/memory.db`. A separate state home gets its own memory file by default. |
| Code graphs and knowledge | Repository graph assignment and separate Estate domain settings apply. See [Estate graphs and knowledge](#estate-graphs-and-knowledge). |

**Run one Crew daemon per team store.** In the team profile, if another
daemon holds the store's claim, a normal startup stops. The explicit
`WICKED_ALLOW_SECOND_DAEMON=1` override warns about split state. It doesn't
combine queues or distribute work. If the claim cannot be checked, startup
can continue with a warning. Investigate any warning before relying on shared
state. See [guard decisions](../packages/crew/src/core/team-daemon-guard.ts#L20).

To share lessons between otherwise separate installations, point
`WICKED_MEMORY_DB` on each at the same compatible Estate Postgres memory
store, including its schema. Use protected environment configuration and
matching repository and project identifiers for scoped memories. Check
`GET /api/v1/system` for the memory store status. A separate memory selection
doesn't require a second writer on the team job service. Sharing memories across
machines is [not tried yet](whats-tested.md) as a complete Crew journey.

**Changing profiles doesn't copy old records.** From the service account in
the configured team environment, inspect the migration plans before deciding
whether to copy them.

```sh
wicked-crew governance migrate --to-team --dry-run
wicked-crew qe migrate --to-team --dry-run
```

For a nondefault state location use the matching `--db` or `--root` option
for that command. Remove `--dry-run` only when you intend to write. If a
governance event couldn't be stored, inspect `governance` in
`GET /api/v1/diagnostics`. The usual local outbox is
`<core db>.governance/emit-outbox.ndjson`. `WICKED_APPS_EMIT_DEADLETTER`
overrides it. Inspect its contents with `wicked-crew governance replay FILE --dry-run`.
When the store is available again, replay the file without `--dry-run`.

### Estate graphs and knowledge

The runtime profile alone does not select an Estate graph. Crew removes that variable
from Estate children and passes a local graph explicitly with `--db`. Postgres graph
URLs go in the child environment, never in process arguments.

A run keeps the graph the engine assigned it. A local graph stays local even
when the daemon has an ambient `WICKED_STORE_URL`. An explicitly configured
Postgres graph is passed as the child's `WICKED_STORE_URL`. Its `schema`
query parameter is preserved; if absent, Crew uses Estate's per-repository
naming rule on the engine's recorded repository remote (`RepoEntry.git_url`).
It uses Crew's repository identity rules: known forge paths are case-insensitive;
generic SSH accounts and relative paths remain distinct. The recorded remote is
the clone URL when Crew cloned the repository, otherwise the checkout's `origin`
read once at registration, and only when the registered folder is the top of its
work tree. A later change to `origin` does not move the graph. A missing remote
requires an explicit schema.

A team repository's graph spec carries no credential. When the spec names a
graph schema (`estate_graph__…`) on the daemon's own team store (the same user,
host, port, database and `sslmode` as `WICKED_STORE_URL`), Crew gives the
Estate child that store's password as `PGPASSWORD`, unless another Postgres URL
in the child's environment (a domain store pin, for example) names a different
store. In every other case Crew adds no password. A `PGPASSWORD` already set in
the daemon's own environment (for a `WICKED_STORE_URL` that carries no password)
reaches an Estate child only while every Postgres URL in that child's `WICKED_*`
variables is on the daemon's team store; a child that names another store gets
no `PGPASSWORD` at all, whatever its graph (a local SQLite graph too), and the
daemon logs that once, by variable name. Give such a store its own credential.
A child with no foreign Postgres URL keeps the inherited value, and so does
every child of a daemon without a team store. A store counts as the daemon's
own when it connects to the same place: either scheme, the host in any case
(an IPv6 address in any spelling), the port zero-padded or not (an omitted
port is the child's `PGPORT`, else 5432, as Estate's driver reads it) and the
user percent-encoded or not.
Registering a repository hands the engine its canonical remote so the engine can
name its team graph. Whether a team graph is built is the engine's answer
(`repoGraphIndexed`), not a file check; a local graph keeps the file check.

The operator memory/proposal client, learning submissions, scheduled knowledge
indexing and `/system` probes have no repository graph: they pass `--db :memory:`. Explicit
`WICKED_MEMORY_DB`, `WICKED_KNOWLEDGE_DB` and `WICKED_XEDGE_DB` store pins
remain independent. Surrounding whitespace is removed from Postgres pins before forwarding; local filename whitespace is preserved. Uppercase Postgres schemes are refused before spawning. Postgres pins must include their schema. `/system`
reports a refused or unavailable memory store as down and retains the cause
in its bounded error text.

The knowledge map first reads visible shapes with an empty graph, then names their
code endpoints using each linked repository's registered graph and canonical remote.
Those reads can supply labels only for that repository's already-visible endpoints;
they cannot add nodes or edges to the map. Label reads are read-only and have a
two-second total budget, with at most one second per call and no retry of a failed graph.
Missing, unavailable or ambiguous graph bindings retain the shape-evidence or symbol-id fallback. Domain pins stay independent
and `WICKED_RUNTIME` stays stripped. Run-scoped calls retain their assigned graph.

For Postgres graphs, use an Estate build that serves these graphs over MCP
and reads `WICKED_STORE_URL`. The [Estate child configuration](../packages/crew/src/core/estate-mcp-client.ts)
also passes the legacy `WICKED_ESTATE_DB` selection for older readers.
Inspect the actual graph binding and store status before relying on the
results. Explicit store selection does not migrate existing graphs.

## The actor model

An authenticated API caller has an actor record.

```json
{ "id": "maria", "kind": "human", "trust": "operator" }
```

- `id` identifies the principal. Use a stable, distinct value.
- `kind` distinguishes a person (`human`), a workload (`agent`), a restricted
  plugin (`plugin`) and internal service activity (`system`).
- `trust` sets the account's role. The route can also require a particular kind.

Read `GET /api/v1/whoami` to check your identity and the daemon’s sign-in
mode. Compare the returned ID with the one you assigned at token creation.

### The trust ladder

Each role includes the permissions of the roles above it in this table.
Some routes also require a person. See [non-human actors](#non-human-actors).

| Trust | What the role can do |
|---|---|
| `observer` | Read shared jobs, their events, documents and the audit trail. Selected reads, including the knowledge map and registry generations, need a human operator. |
| `operator` | Start, steer and cancel jobs. Answer ordinary gates, open chats, register repositories and manage projects. A person can sign helpers in or out. |
| `admin` | Manage rules and settings and archive or restore projects. A human administrator can also manage tokens and open [terminals](#terminals). |

The fallback is `observer` for reads and `operator` for mutations. For
`PATCH /projects/:id` an operator can rename or describe the project.
A change to `status` requires `admin`.

An Apps query of an accepted version needs observer trust and also checks
the caller's kind. An app turn, edit, grant, publish or acceptance needs a
person. Ordinary turns require a distinct reviewer. A separately enabled
one-seat turn waits for a person to inspect and accept the exact candidate.
See [app review and acceptance](data-sources.md#build-and-review-an-app).

A human admin can restart a supervised daemon and manage tokens. An admin
of any kind can write governance rules directly. Keep automation at the
lowest trust it needs.

### Who can set up workers

A human operator can ask a workspace helper for a plan with `/infra` in
their own regular chat. Crew uses the selected published guide for that
turn. The request grants no permission to inspect or change a cluster.

A human administrator can configure workers on an **existing local
Kubernetes cluster**. Start with the [host prerequisites](../README.md#install--quickstart).
For container workers, read `GET /api/v1/system/cluster/options`.
Continue only if `access` is `ready`. The guide list can be available
even if inspection is disabled.

For `POST /api/v1/system/cluster/inspect`, supply the `context` name
from a trusted configuration on the host. Include `useDesktopConfig: true`
when `desktopConfig` is true and omit it otherwise. If `macConfirmation`
is set, expect `409 mac_verification`. Repeat the
inspection as the same administrator with the returned `confirmationCode`
added to the same body. Enter those six digits in the dialog on the service
Mac before the one-minute challenge expires. Setup has its own confirmation
dialog and takes no `confirmationCode`.

Review the target, controller, namespace and `allowedModes`. The `new`
mode installs the controller. The `existing` mode keeps a compatible
controller. If no mode is offered, stop and read `reasons`.

To apply a reviewed choice, the same administrator sends the selected
`mode` and the returned `context`, `target` and single-use `review` to
`POST /api/v1/system/cluster/setup`. An expired or changed review needs
a fresh inspection. A `202` means the request started. Check
`status.state` on the options endpoint for the outcome and inspect
`status.reason` and `status.left` if setup failed.

### Non-human actors

Trust is not the only test. Some routes look at the actor's `kind` too: a person (`human`, with the trust the
route needs) gets them, and every other actor (`agent`, `plugin`, `system`) does not, whatever its trust. They are
the routes that name a data source's connection, change what agents may read, or widen a project. In local
mode (auth off) every caller is the local human, so these rules matter once tokens are in use.

Crew checks some routes for a human caller before checking trust. A non-human
caller gets `403 human_only` at any trust on those routes, including source
management reads, terminals, token management, saving scripts and opening files.
For checks inside a route handler, a caller below the required trust level
gets a 403 without a `code` before the handler can return its specific code.

**Refused to a non-human actor** (403, with the code in brackets):

- a data source's management reads: `GET /sources/:name/catalog`, and `POST …/describe`, `…/privileges`,
  `…/check`, `…/safety` and `…/test` (`human_only`);
- asking and querying a source: `POST /sources/:name/ask` (`ask_human_only`), `…/query`
  (`query_human_only`), `…/test-call` (`test_call_human_only`), and `POST /sources/:name/profile`
  (`profile_human_only`);
- the switches: `PUT /sources/:name/agents` (`agents_switch_human_only`) and `PUT /sources/:name/allow-writes`
  (`writes_switch_human_only`);
- in the registry: confirming an address range or an egress (`address_confirm_human_only`,
  `egress_confirm_human_only`), enabling a write tool (`write_grant_human_only`), reviewing what a tool
  discloses (`disclosure_review_human_only`), a preview whose `auth.ref` names a secret it did not send with the
  preview, such as an `env:` reference or a keychain entry crew already holds (`stored_secret_human_only`), and reading or restoring the registry's generations (`human_only`,
  `restore_human_only`);
- `GET /knowledge/map` (`knowledge_map_human_only`), and approving or declining a `knowledge` proposal
  (`knowledge_review_human_only`);
- approving a rule or memory proposal (`POST /proposals/:id/approve`), and `POST /memory/edit` on a memory that came
  from an approved proposal, because that approves the new words (`proposal_approve_human_only`). Filing a proposal
  and rejecting a rule or memory proposal stay open to an `operator` token of any kind (a proposal filed from a captured decision needs a person here too);
- approving a steering-author run once it has drafted its rules, with `POST /runs/:id/gate` or `POST /runs/:id/resume`,
  because that puts the rules in force (`proposal_approve_human_only`). Starting such a run, approving its plan,
  rejecting its draft and sending the draft back stay open;
- taking a check off a job when it starts (`human_operator_only`): `skipQeAcceptance` or `reducedAssurance: true` on `POST /runs`,
  and `reducedAssurance: true` on `POST /projects/:id/capture` and `POST /projects/:id/demo`. Nothing is started, and
  the refusal is audited as `run.launch_refused`. The same launch without the field stays open. Skipping QE acceptance
  at a gate and consenting to stand-ins (`standIns`) are a person's too, with the same code;
- terminals (`human_only`), and starting, driving or closing an MCP inspector session (no code), see [Terminals](#terminals);
- trackers: `GET /tracker-links`, `POST /tracker-links`, `DELETE /tracker-links/:id`,
  `GET /tracker-links/issues` and
  `GET /sources/:name/trackers` (`tracker_links_human_only`); `GET` and `POST /runs/:id/tracker-actions`
  (`tracker_actions_human_only`); registering a tracker source or switching it on or off
  (`pm_source_human_only`);
  attaching a repository to a project (`repo_attach_human_only`); and `POST /repos` that would point an
  existing repository id at another checkout (409 `repo_exists`);
- an app's changes and grants (`human_only`): `POST /apps/:app/edits`, `undo`, `redo`, `restore`, `turns`, turn acceptance or discard and
  `publish`; `POST` and `DELETE /apps/:app/actions/:id/grant`, `POST …/prepare` and `…/run`; and
  `GET /apps/:app/actions/records/:id`. (`GET /apps/:app/actions/:id/grant` stays an observer read.);
- reading an app's rows, `POST /apps/:app/query`, for an `agent` or `plugin` actor (`human_only`); a `system`
  actor may make it, and a refusal tells it only the status and code;
- `GET /runs/:id/files` and `GET /runs/:id/diff` when the run works in an app's repository
  (`app_files_human_only`).

**Open to an operator account of any kind, agents included: MCP approvals.** A person, an agent or another automated
account with `operator` trust or above may grant an approval (`POST /mcp/approvals`) and revoke it (`DELETE /mcp/approvals/:subject`). Approving a server
lifts the first-use rule for it, and its write tools still ask in balanced mode. Approving a tool lifts the first-use
rule and the write rule for that tool, so governed workers can then call it without the question those rules ask. An
approval never lifts an engine gate or an explicit deny rule. Every grant and revocation is in the audit trail with the
account that made it (`mcp.approval.granted`, `mcp.approval.revoked`). In required mode an `observer` gets
403, and a worker's unit token gets 401.

**Answered in the agent-safe view.** `GET /mcp/servers` (and `?view=agent` for anyone), the answers of a save,
`PATCH /mcp/servers/:name` and a test, `GET /audit` and `GET /apps/:app` give a non-human actor no host, port,
database, login, URL, command, path, address, secret reference or connection descriptor. The audit lines of
the `mcp.*`, `apps.source.*`, `apps.action.*` and `knowledge.source.*` families keep only an allowlist of
their fields. The trail on disk is unchanged, and a person reads every line whole.

**Programs on the daemon host.** Only a person may name a command that runs on the daemon host, or
approve an install there. In required mode every other actor is refused these, whatever its trust. It can still launch
governed work that runs code on the host.

Whole requests refused with `human_only`:

- terminals: `/terminals` and `/ws/terminals`;
- saving a script (`POST /scripts`), and opening a file with the host's default application (`POST /open`);
- signing a seat in or out: `POST /seats/:cli/logout`, `POST` and `DELETE /seats/:cli/container-login`, and
  `POST /seats/:cli/container-logout`.

Requests refused with `host_program_human_only`:

- previewing or testing an `mcp-stdio` server, or switching one on. Switching one
  off is allowed unless it is a tracker source. Tracker switches require a person
  in both directions (`pm_source_human_only`);
- a plan step or a preset step that carries an `executor` (its own command): `POST /runs`, `POST /runs/:id/plan`,
  `POST /runs/:id/gate` and `PUT /presets/:name`;
- approving a consent gate, the one before a job installs an MCP server or an editor plugin or publishes an app. A plain
  approve counts, and so does every request that approves a gate: `POST /runs/:id/gate`, `resume`, `reassign` and `plan`,
  a chat message that continues a paused run, and a standing order. A gate whose kind crew cannot read is refused too.
  Declining stays allowed, and each refusal is audited as `gate.consent_refused`;
- a campaign with a `tool` scenario (`POST /campaigns`);
- changing `worker_config_root` in `PUT /settings`, because a worker's CLI can run hooks from that folder.

A `clisJson` from a non-human actor only picks seats. Crew looks up each seat by its `key` and uses its own record, so
a changed command, model or other field is ignored; a role the caller turned off stays off. A seat that is not on the
roster is a 400.

**Give operator access only to people or programs you trust with the
service machine.** Operators can launch saved workflows, register code and
start jobs that run repository checks. A client that only watches jobs should
use `observer`. Review existing workflows, installed tools and automation
when changing who may operate the service.

Repository checks can use a host sandbox on Linux and as a fallback on
macOS. Setting `WICKED_FLOOR_RUNNER=container` requires a container for
those checks. The separate `verify` step in `qe-author-tests` executes
repository tests directly on the service machine without a sandbox, even
with that setting. Use a trusted checkout on a dedicated test host.

**Upgrading.** A workflow, campaign, paused run or document that a non-human token saved with its own command before
this rule keeps that command. Review the `preset.saved`, `campaign.launched` and `run.launched` audit entries whose
actor is not `human`, and delete or cancel what you do not recognise. A non-human token could also approve an install:
look for `gate.decided` entries whose actor is not `human` and whose run is an `mcp-server` or `editor-plugin` job. A
`choice` that starts with `consent:` names one, but a plain `approve` or a `via` of `resume` or `reassign` could be one
too. Then remove any MCP server, plugin or CLI configuration entry that you do not recognise. A pipeline that needs a command can use a
workflow that a person saved once: the token launches it by name.

### Terminals

A terminal (`POST /terminals`, then `/ws/terminals/:id`) is a shell on the daemon host, running as the daemon's user.
Whoever has one can read that user's files, including `tokens.json`, the audit log and other people's private chat
files, and can reach the network. In required mode the following rules apply.

- Only a **human admin** may open, attach to, resize or close a terminal. Another person gets 403
  `terminal_admin_only`. An actor that is not a person gets 403 `human_only`, whatever its trust.
- `WICKED_CREW_TERMINAL_TRUST=operator` in the daemon's environment also allows human operators. Set it only if you
  trust every operator with the daemon's own account. Any value other than `admin` or `operator` fails the boot.
- **Signing a helper in or out needs no shell.** Crew opens a terminal for that one command, and the human operator who
  started it may attach to, resize and close that terminal. Pi is the exception: its container-seat sign-in runs Pi's
  own interactive program on the daemon host, which accepts shell commands, so starting it needs the same person as a
  terminal.
- **A command typed into the MCP inspector follows the terminal rule** (`POST /mcp-inspect/sessions` with a `command`),
  because it starts any program with any arguments and shows what the program prints. Another person gets 403
  `terminal_admin_only`. Connecting the inspector to a registered server or a URL stays open to human operators.
- `GET /health` answers `terminal: { allowed, reason? }` for the person asking.

The default local actor is an admin. For a shared service, choosing a
stricter terminal role alone doesn't make operator access suitable for
untrusted users. Only grant it to people you trust with the service account.
Without a terminal, a human operator can still start a program on the service
machine by previewing or testing an `mcp-stdio` server.

**Upgrading.** Before this rule every human operator could open a terminal. **After the upgrade human operators lose
terminals, unless the server sets `WICKED_CREW_TERMINAL_TRUST=operator`.** Restart the daemon after you set it. No setting
gives a terminal to an actor that is not a person. Who may approve an MCP server or tool does not change: accounts with
`operator` trust or above, agents included.

### When a request is refused

- **401** — required mode, and the request carries no token, a malformed
  `Authorization` header, or a token no verifier recognizes. The response
  carries `WWW-Authenticate: Bearer` and a JSON `error` naming which of the
  two it was. This includes the `/ws` upgrade: a bad WS handshake fails as an
  HTTP 401, not a silent hang.
- **403** — the token was valid but the actor lacked the required trust or kind.
  Check the reason and `GET /api/v1/whoami`.
- CORS preflights (`OPTIONS`) are answered before the token check — browsers
  do not send `Authorization` on them.
- The SPA shell and its static assets stay public (they are not under
  `/api/v1`), so a hosted skin can load and *ask* for a token.

## Workload tokens

Crew stores static bearer token hashes and actor mappings in
`~/.config/wicked-crew/tokens.json`. `WICKED_CREW_TOKENS` overrides the file
path. Keep the original bearer in a secret store. The file cannot supply the
original bearer to a client.

### Create, list or revoke a token

Run `wicked-crew token create` as the service user to create the first
administrator. The CLI prints only the bearer on standard output. A running
service can accept the new token on the next authenticated request.

Once signed in as a human administrator, use the API to manage other tokens.

| Request | Result |
|---|---|
| `POST /api/v1/auth/tokens` | Send `label`, `actor`, `kind` and `trust`. A `201` returns the bearer once. Store it privately. Agent tokens cannot receive admin trust. |
| `GET /api/v1/auth/tokens` | List labels, actors, creation times and recent use. `managedOutside` marks an externally managed entry. |
| `DELETE /api/v1/auth/tokens/:id` | Revoke the token immediately. A `409 last_admin` means another administrator token is needed first. |

The API defaults to a human operator when trust and kind are omitted.
The CLI defaults to a human admin. Set `trust`, `kind` and `actor` explicitly
for each identity. Without an actor ID Crew [derives one from the label](../packages/crew/src/api/auth-tokens.ts#L264).
Different tokens can represent the same actor. Use a distinct actor ID for
each person and each program. See [CLI defaults](../packages/crew/src/cli/token.ts#L64)
and [store defaults](../packages/crew/src/api/auth-tokens.ts#L254).
The API allows at most 200 tokens and ten creations per minute.

Revocation through the API closes the event and terminal sockets that
used the token. It does not revoke provider-issued sessions. If another
tool manages this file, update that configuration too. Otherwise the next
synchronization could restore a revoked entry.

### Diagnose a token file change

- An authenticated request triggers a reload after a manual edit. Until
  then the previous tokens and sockets can still work. Prefer the API
  for immediate changes.
- If a reload fails, Crew keeps the previous tokens in force and refuses
  API changes. Check `GET /api/v1/auth/tokens` and the `authTokens.reload_error`
  field in diagnostics. Fix the file before relying on a manual revocation.
- On startup, malformed entries and duplicate hashes block the service.
  A missing file leaves no static tokens. A wildcard listener still needs
  a static token before startup.
- Keep the file owned by the service user with mode `0600`. The CLI checks
  ownership. The API refuses a symlinked file and preserves unknown entry
  fields when it rewrites the file.
- Creating a token leaves the authentication mode unchanged. Restart the
  service to change the authentication mode or listener.

## Identity provider tokens

The API can verify OIDC bearer tokens for human callers. Verify the
identity and role returned by `/whoami` before relying on a provider setup.
The complete sign-in journey with a live identity provider still needs a run.
Configure it in `~/.config/wicked-crew/auth.json` (override: `WICKED_CREW_AUTH_CONFIG`):

```json
{
  "oidc": {
    "issuer": "https://idp.example.com",
    "audience": "wicked-crew",
    "jwksUri": "https://idp.example.com/.well-known/jwks.json",
    "claims": { "id": "sub", "trust": "wicked_trust" },
    "defaultTrust": "observer"
  }
}
```

Auth mode (`WICKED_RUNTIME=team` or `WICKED_CREW_AUTH=required`) is controlled by environment variables, not by this file.

- **`issuer`** (required) — must match the `iss` claim in the JWT. Used for
  OIDC discovery (`{issuer}/.well-known/openid-configuration`) when `jwksUri`
  is not provided explicitly.
- **`audience`** (required) — checked against the JWT `aud` claim.
- **`jwksUri`** (optional) — skip OIDC discovery and fetch keys directly.
- **`claims.id`** (default `sub`) — JWT claim used as the actor `id`.
- **`claims.trust`** (optional) — JWT claim that maps to `observer` / `operator` /
  `admin`; values not in that set fall back to `defaultTrust`.
- **`defaultTrust`** (default `observer`) — trust assigned when no valid
  `claims.trust` value is present. Least-privilege default.
- **`allowRanges`** (optional) — loopback or private CIDR ranges the IdP may be
  reached at, for an IdP named by a host name on a private network (for example
  `["10.20.0.0/16"]`). Only ranges inside `127.0.0.0/8`, `::1/128`, `10.0.0.0/8`,
  `172.16.0.0/12`, `192.168.0.0/16` or `fc00::/7` are accepted.

Discovery and key requests go through crew's dialer: the host is resolved once,
every address it resolves to is checked, the connection goes to the checked
address (TLS still verifies the host name), and a redirect is refused. By default
only public (global unicast) addresses are reached, over https. An `issuer` or
`jwksUri` written as a loopback or private IP literal, or as `localhost`, is
reachable at that address; a private host NAME needs `allowRanges`. `allowRanges`
grants an address range only: private destinations still need https (plain
http is accepted on loopback alone). The `jwks_uri` a
discovery document names gets the same policy and never widens it. Link-local
(including `169.254.169.254`), CGNAT, `0.0.0.0/8` and the cloud metadata
addresses are always refused.

Upgrading with an IdP on a private network named by host name: add its range,
for example

```json
{ "oidc": { "issuer": "https://idp.corp.internal", "audience": "wicked-crew", "allowRanges": ["10.20.0.0/16"] } }
```

Supported algorithms: RS256/384/512, ES256/384/512, PS256/384/512.
JWKS keys are cached per issuer with a 5-minute TTL; an unknown `kid` triggers
one immediate re-fetch before failing.

The verifier sits behind `TokenVerifier` (`packages/crew/src/api/auth.ts`) — the same
pluggable interface the static-token verifier uses. No route or hook changes
are needed when switching from static tokens to OIDC.

## Find out who made a decision

Crew records the actor on privileged actions. Start with the run's audit
entries when you need to distinguish a worker from the account that made a
decision.

- **The audit trail** — one JSON line per privileged action in
  `~/.wicked-crew/audit.log` (override: `WICKED_CREW_AUDIT_LOG`), read back by
  `GET /api/v1/audit` (`?runId=` / `?action=` / `?limit=`, newest first).
  Recorded actions, by family (`?action=` takes the full name):
  - runs and gates: `run.launched`, `run.cancelled`, `run.resumed`, `run.injected`, `run.reassigned`,
    `run.launch_refused`,
    `run.resolved`, `run.delivered`, `run.ended`, `run.landing_failed`, `run.rigor.raised`,
    `run.power_mode.toggled`, `run.power_mode.paused`, `gate.decided` (including approve-via-resume),
    `gate.qe_skipped`, `elicitation.resolved`, `guidance.set`, `unit.inspected`;
  - governance: `governance.policy.upserted|retired`, `governance.rule.upserted|retired`,
    `governance.steering.imported|declined`, `governance.deadletters.replayed`;
  - settings, projects and presets: `settings.updated`, `project.created`, `project.archived`,
    `repo.created`, `preset.saved|deleted`, `persona.saved|removed`, `schedule.saved|deleted|run_now`;
  - Apps: `apps.app.created`, `apps.version.landed`, `apps.turn.launched`, `apps.action.granted|revoked|ran`,
    `apps.source.uploaded|asked|queried|test_call|writes_allowed|writes_disallowed`;
  - agents and data: `knowledge.source.catalog_visible|catalog_hidden`,
    `knowledge.source.agent_query_allowed|agent_query_disallowed`, `knowledge.source.agent_projects_set`,
    `knowledge.source.agent_query`, `knowledge.source.profiled`,
    `knowledge.source.tracker_linked|tracker_unlinked`;
  - the registry: `mcp.server.saved|enabled|disabled|removed|address_confirmed|egress_confirmed`,
    `mcp.secret.set`, `mcp.tool.updated|write_granted|disclosure_reviewed`,
    `mcp.approval.granted|revoked|withdrawn|partial`, `mcp.registry.restored`;
  - and others, among them chats' proposals, campaigns, Learn's schedules, insights and voice.

  Appends are loud-non-fatal: an unwritable trail never turns a valid gate approval into a 500, but it is
  said, not swallowed.
- **Bus events** — every `wicked.crew.project.*` emit's `actor` field is the
  authenticated actor id (the attaching *surface* — studio/interactive/cli/api
  — still rides separately where it always did).
- **Gate decisions** — "who approved" is the `gate.decided` audit entry; the
  engine's durable `interaction_requests` row records *that* the gate resolved,
  the trail records *who*.

See [the API types](../packages/crew-api-types/README.md) for actor and audit records.

## CORS pairing

Network binds require authentication. In required mode Crew reflects any
origin by default. Set `WICKED_CREW_ALLOWED_ORIGINS` to a comma-separated list
to limit which browser origins can read responses. Crew also allows
`http://localhost:<port>` and `http://127.0.0.1:<port>` with an explicit port
even when you set the list. Clients still need their own bearer token.
`Authorization` is in `Access-Control-Allow-Headers` so browser skins can send
the token.

In local mode (auth off) there is no token, so crew guards the browser boundary
itself (crew#1048, `packages/crew/src/api/origin-guard.ts`):

- **Every request's Host must be a loopback name** (`127.0.0.1`, `localhost`,
  `[::1]`). A page that reaches the daemon through DNS rebinding arrives under
  its own name and gets 403 `origin_refused`, plain reads included. The worker
  MCP routes (`/mcp/call`, `/mcp/tools`, `/mcp/ask`) are exempt: the seat
  gateway reaches them under a host alias, and the engine checks their unit
  token in every mode. `POST /apps/check` (the `apps_check` Tool's route) is
  exempt the same way: its body's unit token is its only credential, and it
  answers 503 and does nothing while the engine cannot verify one.
- **A write or a WebSocket upgrade must come from the daemon's own origin, or an
  allowed one.** Allowed means studio's dev server (`http://127.0.0.1:4200`,
  `http://localhost:4200`) or an entry in `WICKED_CREW_ALLOWED_ORIGINS`. Any
  other page (another dev server, an app an agent built) gets 403
  `origin_refused`, and so does a write marked cross-site by `Sec-Fetch-Site`
  without an `Origin`. This matters most for `/ws` and `/ws/terminals/:id`,
  which CORS never covers.
- **CORS is reflected only for those allowed origins**, so other pages cannot
  read responses either.
- **Interactive documents are sandboxed in the response** (`Content-Security-Policy:
  sandbox allow-scripts`), so a document opened directly, outside studio's
  sandboxed frame, runs with an opaque origin and cannot use the API.

Required mode is unchanged by this guard.

## WebSockets

`/ws` and `/ws/terminals/:id` sit behind the same boundary. The upgrade
request authenticates via `Authorization: Bearer` — or, because the browser
`WebSocket` constructor cannot set headers, via a subprotocol or
`?access_token=<token>` (RFC 6750 §2.3). Prefer the subprotocol, which is a
request header, so it is in no URL (crew's own logger never records request headers; a proxy in front of crew must not log
`Sec-WebSocket-Protocol` either):
`new WebSocket(url, ['wicked.bearer', 'wicked.token.' + base64url(token)])`.
The server agrees to `wicked.bearer` only. Order: `Authorization` header,
subprotocol, query; the subprotocol and query forms are accepted **only** on
the WS paths. `/ws/terminals/:id` follows the same rule ([Terminals](#terminals)) whichever way the token arrives. A missing/bad token fails the upgrade with
HTTP 401.

## Env reference

| Variable | Effect |
|---|---|
| `WICKED_RUNTIME=team` | Forces auth required (deny-dominant — an explicit `WICKED_CREW_AUTH=off` cannot override it). |
| `WICKED_CREW_AUTH` | Outside team mode, set `required` or `off`. An unset or blank value selects `off`. Unrecognized nonblank values prevent startup. Team mode always requires authentication. |
| `WICKED_CREW_TOKENS` | **Daemon side.** Token file path (default `~/.config/wicked-crew/tokens.json`) — who may call this daemon. Grants a client nothing. |
| `WICKED_CREW_TOKEN` | **Client side.** The bearer the `wicked-crew` CLI sends as `Authorization: Bearer <token>` on every daemon call, `start` and the `mcp` verbs included. One character from the plural above, opposite meaning — see below. |
| `WICKED_CREW_AUTH_CONFIG` | auth.json path (default `~/.config/wicked-crew/auth.json`). |
| `WICKED_CREW_TERMINAL_TRUST` | In required mode, set `admin` or `operator` for the trust a person needs to open a terminal on the daemon host. An unset or blank value selects `admin`. Unrecognized nonblank values prevent startup. See [Terminals](#terminals). |
| `WICKED_CREW_ALLOWED_ORIGINS` | Comma-separated browser origins. Required mode allows any origin by default and keeps the HTTP loopback exceptions described above. |
| `WICKED_CREW_AUDIT_LOG` | Audit trail path (default `~/.wicked-crew/audit.log`). |

The daemon's readiness line reports the resolved mode:
`WICKED_CREW_READY {"mode":"serve", …, "auth":"required"}`.

### `WICKED_CREW_TOKEN` vs `WICKED_CREW_TOKENS`

They differ by one character and mean opposite things, so they are worth stating side by side:

| | `WICKED_CREW_TOKEN` (singular) | `WICKED_CREW_TOKENS` (plural) |
|---|---|---|
| Whose | the **client's** (the `wicked-crew` CLI) | the **daemon's** |
| Value | the original bearer shown at creation | a **path** to `tokens.json` |
| Effect | sent as `Authorization: Bearer <token>` | decides which tokens the daemon accepts |
| Set it where | the shell you run `wicked-crew start`, `gate`, `mcp`… in | the environment the daemon serves in |

If the CLI returns `401` and says it sent no bearer, check the singular
variable in the shell running the command. The plural value is a file path.
Setting it on the client alone never supplies the bearer.

[Back to Crew](../README.md) · [Running jobs](running-jobs.md) · [What’s tested](whats-tested.md)
