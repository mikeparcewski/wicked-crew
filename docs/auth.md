# Identity & auth: the actor contract on the wicked-crew API

wicked-crew's daemon has two deployment shapes, and they differ in exactly one
thing: whether a request must prove who it is.

| | **Local (the default)** | **Team / hosted** |
|---|---|---|
| Trigger | nothing — zero config | `WICKED_RUNTIME=team` or `WICKED_CREW_AUTH=required` |
| Bind / CORS | `127.0.0.1`; CORS for studio's dev server (`:4200`) and `WICKED_CREW_ALLOWED_ORIGINS` only | any origin (or an allowlist) — see [CORS pairing](#cors-pairing) |
| Token | none | `Authorization: Bearer <token>` on every `/api/v1` and `/ws` request |
| Actor | implicit `{id:"local", kind:"human", trust:"admin"}` | resolved from the token |

**Local is sacred.** The zero-config solo deployment behaves exactly as it
always has: no token file is read, no request is denied, and the whole trust
model is the loopback bind. What changed is only that every request now
*carries* an actor — the implicit full-trust local one — so run provenance,
gate decisions, and bus events downstream have ONE shape whether or not auth
is on.

## Reaching the daemon from another machine (`--host`)

By default the daemon binds `127.0.0.1`: only this machine can reach it, and nothing below applies. A teammate's
machine reaches it only if you opt in with `wicked-crew serve --host 0.0.0.0` (or `--host ::`): every interface. Write the
address after a space (`--host=0.0.0.0` is refused, not guessed at). There is no environment variable for it, so a daemon
never starts exposed by accident.

**Only loopback or a wildcard.** A bind to one specific interface address is refused: it is not served on `127.0.0.1`,
which the daemon's own `wicked-crew status`, `gate` and `mcp` and its install workers (and their consent check, which
needs a loopback peer) dial, so they would stop working. Bind the wildcard and restrict who can reach the port with a
firewall, or put a TLS reverse proxy in front.

A wildcard bind is **refused at boot**, with the fix named, unless both hold:

1. authentication is required (`WICKED_CREW_AUTH=required`, or `WICKED_RUNTIME=team`), and
2. at least one token is registered (`wicked-crew token create` where your build has it; see "Workload tokens").

The daemon speaks plain HTTP, so a bearer token crosses the network in the clear: put TLS in front (a reverse proxy)
before exposing it beyond a trusted network. Boot prints a warning on every network bind.

What changes with a network bind, and what does not:

- **Not every route checks the bearer.** In required mode these skip it by design and are guarded by their own
  credential: the unit-token routes (`/mcp/call`, `/mcp/tools`, `/mcp/ask`, `/apps/check`, `/apps/produce`, `/insights/facts`, `/deliver/text`) and the install-consent
  path (a loopback peer plus a capability); the studio's public assets and CORS preflights are open too. They are reachable
  over the network, so the firewall or proxy is part of the protection.
- **Host and Origin.** The loopback-only Host/Origin guard (which exists to stop a web page on the same machine, or a
  DNS-rebinding page, from reaching an unauthenticated daemon) applies only with auth off, which a network bind refuses.
  With auth required, the API needs a bearer token, so a foreign page holds nothing; cross-origin browsers are governed
  by `WICKED_CREW_ALLOWED_ORIGINS` (see "CORS pairing").
- **Studio's auth proxy.** It adds the bearer token for whoever reaches it. Run it on the daemon's machine (loopback)
  or behind your own login; **never expose the proxy itself on a network**, or anyone who reaches it holds the token.
- **Tokens.** The boot check reads `tokens.json` once to see that a token exists (the daemon then loads it itself). After that a change is picked up with no restart, at the next authenticated request, so a token removed by hand stays live until something next touches the daemon; use `DELETE /auth/tokens/:id` for an immediate revoke (see "Workload tokens").
- **Loopback is IPv4 only.** `--host` takes `127.0.0.1` or a wildcard; `::1` and names are refused like any specific address.

## Authentication and Estate stores

`WICKED_RUNTIME=team` requires authentication in Crew. It does not select an
Estate database. Crew removes that variable from Estate children and passes
a local graph explicitly with `--db`. Postgres graph URLs are passed only in the
child environment, never in process arguments.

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

Estate MCP releases up to 0.39.2 refuse a Postgres graph: their MCP graph path is SQLite-only.
Direct store checks report that refusal; the knowledge map retains fallback labels. Estate main serves a
Postgres code graph over MCP since wicked-estate#733 and selects the store from `WICKED_STORE_URL` since
wicked-estate#748, so the first Estate release cut after #748 is the minimum for every read of a Postgres
code graph (the relay's graph lookups, `FetchContent` and `ContextBundle` included). A local graph on a
team daemon needs neither. Explicit store selection
does not migrate existing local graphs.

Crew also sets the legacy `WICKED_ESTATE_DB` variable to the identical Postgres URL,
because Estate releases up to 0.39.2 do not select a store from `WICKED_STORE_URL` alone.
This prevents those builds from silently falling back to a local graph: they refuse
that PG selection with its named cause. The legacy pin can be removed once crew's minimum
Estate includes wicked-estate#748.

## The actor model

Every request under `/api/v1` and `/ws` acts as an **actor**:

```json
{ "id": "maria", "kind": "human", "trust": "operator" }
```

- `id` — a stable principal id. Replaces the free-text actor strings that any
  caller could spoof (locked decision #6): bus events
  (`wicked.crew.project.*`) and the audit trail now carry the *authenticated*
  id, never a caller-supplied label.
- `kind` — `human` (a person: local operator or an OIDC-authenticated user),
  `agent` (a workload: CI, a bot, another daemon), or `system` (an internal
  process actor: the wicked-core bus bridge, daemon-internal lifecycle emitters,
  and other principal-less system components that must be distinguishable from
  workload agents in the audit trail).
- `trust` — a rung on the ladder below.

`GET /api/v1/whoami` answers the actor a request authenticated as, plus the
daemon's auth mode — the cheap probe a skin calls to decide what to render.

### The trust ladder

Minimal by design: three rungs, `admin` > `operator` > `observer`.

| Trust | May do |
|---|---|
| `observer` | The reads: GETs, the `/ws` event stream, the audit trail. A few reads need a human operator (`GET /knowledge/map`, `GET /mcp/registry/generations`, an app's action record), and a non-human actor gets some reads in an agent-safe view (see [Non-human actors](#non-human-actors)). |
| `operator` | The work: launch/steer/cancel runs, answer gates and elicitations, open chats, register repos and save workflows, project CRUD and membership, and signing a helper in or out (see [Terminals](#terminals)). See [Non-human actors](#non-human-actors) for what is a person's only. |
| `admin` | The governance surface: policy/rule writes and retirements, `PUT /settings`, project **archive/restore**. For a human admin: tokens, and terminals on the daemon host. |

Unlisted routes follow the default rule — reads need `observer`, mutations
need `operator` — so there is no per-route registry to drift. One rule is
body-dependent: `PATCH /projects/:id` is an `operator` rename/describe unless
the patch touches `status` (archive/restore), which is `admin`.

Apps (DES-APPS-001) adds two rules. `POST /apps/:app/query` is a read of a named
query, so it needs `observer` (the route itself refuses a version with no accepted
receipt, and a `plugin` actor). And the routes that accept a version or a grant
(`POST /apps/:app/edits`, `undo`, `redo`, `restore`, the actions routes and
`publish`) need a **human** actor at `operator` or above: an authenticated
`kind: agent` token is refused with 403 `human_only` whatever its trust.
`POST /apps/:app/turns` (a chat message to an app, K5) is human-only too: a turn
is a person's message, so an agent-kind token cannot start one (403 `human_only`)
and no seat can drive an app's changes. Its tree is accepted only after a review by
a seat distinct from its builder. `POST /apps/check` is the turn's check step only:
it is authenticated by the unit's capability token in the body (bearer-exempt, like
`/mcp/call`), and any unit but the run's `check` step is refused (403 `not_the_check`).

The implicit local actor is `admin`: a solo deployment has one human and no
boundary worth drawing between that human and the daemon.

### Non-human actors

Trust is not the only test. Some routes look at the actor's `kind` too: a person (`human`, with the trust the
route needs) gets them, and every other actor (`agent`, `plugin`, `system`) does not, whatever its trust. They are
the routes that name a data source's connection, change what agents may read, or widen a project. In local
mode (auth off) every caller is the local human, so these rules matter once tokens are in use.

The trust check runs first: a token below the route's rung gets the trust check's own 403, which carries no
`code`. The codes below are what a non-human actor at or above the rung gets. A source's management reads are
the exception: they answer `human_only` at any trust.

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
- trackers: `GET`, `POST` and `DELETE /tracker-links`, `GET /tracker-links/issues` and
  `GET /sources/:name/trackers` (`tracker_links_human_only`); `GET` and `POST /runs/:id/tracker-actions`
  (`tracker_actions_human_only`); registering a GitHub Issues or Jira source (`pm_source_human_only`);
  attaching a repository to a project (`repo_attach_human_only`); and `POST /repos` that would point an
  existing repository id at another checkout (409 `repo_exists`);
- an app's changes and grants (`human_only`): `POST /apps/:app/edits`, `undo`, `redo`, `restore`, `turns` and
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

**Programs on the daemon host (crew#1323).** Only a person may name a command that runs on the daemon host, or
approve an install there. In required mode every other actor is refused these, whatever its trust. It can still launch
work that runs code on the host; see "What an `operator` token can still do" below.

Whole requests refused with `human_only`:

- terminals: `/terminals` and `/ws/terminals`;
- saving a script (`POST /scripts`), and opening a file with the host's default application (`POST /open`);
- signing a seat in or out: `POST /seats/:cli/logout`, `POST` and `DELETE /seats/:cli/container-login`, and
  `POST /seats/:cli/container-logout`.

Requests refused with `host_program_human_only`:

- previewing or testing an `mcp-stdio` server, or switching one on (switching one off is allowed);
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

**What an `operator` token can still do.** It can launch governed work: crew's own seats, workflows that are already
saved, and an agent campaign. It can also register the repository that work runs on. **Treat an `operator` token as able
to run code on the daemon host**, because repository code can run there on any seat floor:

- The repository's checks run in a host sandbox on Linux, and on macOS when the checks container cannot start. Setting
  `WICKED_FLOOR_RUNNER=container` keeps them off the host: they run in the container or not at all.
- The test step of the `qe-author-tests` workflow runs the repository's tests on the host without a sandbox.
  `WICKED_FLOOR_RUNNER` does not change that step.

Give `operator` only to a token you trust with that; a token that only watches needs `observer`.

**Upgrading.** A workflow, campaign, paused run or document that a non-human token saved with its own command before
this rule keeps that command. Review the `preset.saved`, `campaign.launched` and `run.launched` audit entries whose
actor is not `human`, and delete or cancel what you do not recognise. A non-human token could also approve an install:
look for `gate.decided` entries whose actor is not `human` and whose run is an `mcp-server` or `editor-plugin` job. A
`choice` that starts with `consent:` names one, but a plain `approve` or a `via` of `resume` or `reassign` could be one
too. Then remove any MCP server, plugin or CLI configuration entry that you do not recognise. A pipeline that needs a command can use a
workflow that a person saved once: the token launches it by name.

Local mode is not affected, because every caller is the local person. Governed workers are not affected either: they
hold unit tokens, not bearers.

### Terminals

A terminal (`POST /terminals`, then `/ws/terminals/:id`) is a shell on the daemon host, running as the daemon's user.
Whoever has one can read that user's files, including `tokens.json`, the audit log and other people's private chat
files, and can reach the network. In required mode:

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

**Upgrading.** Before this rule every human operator could open a terminal. **After the upgrade human operators lose
terminals, unless the server sets `WICKED_CREW_TERMINAL_TRUST=operator`.** Restart the daemon after you set it. No setting
gives a terminal to an actor that is not a person. Who may approve an MCP server or tool does not change: accounts with
`operator` trust or above, agents included.

In local mode nothing changes: the caller is the implicit local admin.

**An operator token is still a way onto the host.** The terminal rule closes the direct shell. It does not make a human
`operator` harmless. A human operator can still preview, save and test an `mcp-stdio` server, which starts the command
they name on the daemon host as the daemon's user, and can then connect the MCP inspector to that saved server and read
what it prints. An actor that is not a person is refused those starts (`host_program_human_only` for a preview or a
test). Give `operator` only to people you trust with that account.

**An admin token of any kind writes rules directly.** `POST /governance/rules` and the other governance writes ask for
`admin` trust and do not look at the actor's kind. Do not give an automated account `admin`.

### Deny semantics

- **401** — required mode, and the request carries no token, a malformed
  `Authorization` header, or a token no verifier recognizes. The response
  carries `WWW-Authenticate: Bearer` and a JSON `error` naming which of the
  two it was. This includes the `/ws` upgrade: a bad WS handshake fails as an
  HTTP 401, not a silent hang.
- **403** — the token was valid but the actor sits below the route's rung.
  The `error` names both the required and the held trust.
- CORS preflights (`OPTIONS`) are answered before the token check — browsers
  do not send `Authorization` on them.
- The SPA shell and its static assets stay public (they are not under
  `/api/v1`), so a hosted skin can load and *ask* for a token.

## Workload tokens (v1's verifier)

Static bearer tokens, mapped to actors in
`~/.config/wicked-crew/tokens.json` (override: `WICKED_CREW_TOKENS`).
**Hashed at rest** — the file stores `sha256(token)`, never the token:

```json
{
  "version": 1,
  "tokens": [
    {
      "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "actor": { "id": "ci-runner", "kind": "agent", "trust": "operator" },
      "label": "nightly CI"
    },
    {
      "sha256": "...",
      "actor": { "id": "bus-bridge", "kind": "system", "trust": "operator" },
      "label": "wicked-core bus bridge"
    }
  ]
}
```

Minting one, without hashing by hand:

- **API (a human admin only):** `POST /api/v1/auth/tokens {label, trust?, kind?, actor?}` answers the bearer ONCE (201,
  `Cache-Control: no-store`); `GET /api/v1/auth/tokens` lists label, actor, created and last used (never a hash or bearer);
  `DELETE /api/v1/auth/tokens/:id` revokes. The daemon writes `tokens.json` atomically at 0600 and picks any change up with
  no restart (a hand edit too: an unreadable edit keeps the previous set and refuses API changes). The last admin token
  cannot be revoked (409 `last_admin`). An agent token is never `admin`. At most 200 tokens and 10 mints a minute.
- **CLI, the headless first token:** `TOKEN=$(wicked-crew token create --label "first admin")` prints the bearer alone on
  stdout. A running team daemon accepts it on its next request.
- **Revoking ends live sessions.** A revoked token (the API, or a hand edit the daemon reloads) closes every `/ws` and terminal
  socket it opened (close code 1008, then the connection is destroyed at once, so a client that never answers the close cannot keep typing); another token cannot attach a terminal a token already holds. OIDC sessions are not covered.
- **A hand edit takes effect at the next authenticated request** (there is no file watcher): a token removed by hand stays live, and its sockets stay open, until something next touches the daemon. Use `DELETE` for an immediate revoke.
- **A broken file is visible, not silent.** If `tokens.json` cannot be re-read (malformed hand edit, bad permissions), the
  daemon keeps the previous set in force, so a token you removed by that edit is STILL valid until the file is fixed.
  `GET /auth/tokens` and `GET /diagnostics` (`authTokens.reload_error`) say why; the API refuses changes meanwhile.
- **Rewrites:** the API rewrites the file formatted, keeps unknown top-level keys and per-entry fields, and refuses a symlinked
  file. A hand-written entry can be revoked through the API (shown as `managedOutside`); config management that owns the file will
  put it back. Run `wicked-crew token create` as the daemon's user (it refuses a file owned by another user).
- **Local mode is untouched:** with auth off the daemon does not create or demand `tokens.json`, and no request needs a token, until you mint one. `GET /auth/tokens` and `GET /diagnostics` may READ an existing file (to list it, or to report `reload_error`); they never write it.

By hand:

```bash
TOKEN=$(openssl rand -hex 32)          # give this to the client
printf '%s' "$TOKEN" | shasum -a 256   # put this hex in tokens.json
```

Rules the loader enforces:

- A **malformed file or entry fails the daemon's boot**, loudly, naming the
  entry and field — a typo'd trust level must never silently lock someone out
  or half-demote them.
- A **missing file** in required mode boots with a loud warning and an empty
  set: every request 401s until tokens are registered (fail closed, but
  diagnosable).
- Duplicate hashes are rejected (two actors behind one token is ambiguity).
- The file should be `chmod 600`; the daemon warns when it is group/world
  accessible.
- No restart is needed after editing the file: the daemon re-reads it when it changes, and the next authenticated request picks the edit up (a malformed edit keeps the previous set, see above). A restart is only for what is read at boot: the bind, and the auth mode (`WICKED_RUNTIME`, `WICKED_CREW_AUTH`).

## The OIDC seam

OAuth/OIDC for humans is **implemented** (shipped in [wicked-crew#249](https://github.com/mikeparcewski/wicked-crew/issues/249)).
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

The verifier sits behind `TokenVerifier` (`src/api/auth.ts`) — the same
pluggable interface the static-token verifier uses. No route or hook changes
are needed when switching from static tokens to OIDC.

## Actor threading: where the identity lands

The engine's `LaunchOptions` (wicked-core-ts 0.6.0) carries no actor field, so
actor provenance is recorded crew-side:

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

When the engine grows an actor field on `LaunchOptions`, the adapter threads
the same `Actor` through — the shape is already the wire contract's
(`wicked-crew-api-types`: `Actor`, `TrustLevel`, `AuditEntry`, `WhoAmI`).

## CORS pairing

CORS beyond the machine is allowed **exactly when auth is required** (the R2
gap's fix). In required mode any origin is reflected, because a bearer token
carries no ambient credential and a foreign page without one holds nothing.
`WICKED_CREW_ALLOWED_ORIGINS` (comma-separated) narrows that to an allowlist.
`Authorization` is in `Access-Control-Allow-Headers` so browser skins can send
the token.

In local mode (auth off) there is no token, so crew guards the browser boundary
itself (crew#1048, `src/api/origin-guard.ts`):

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
| `WICKED_CREW_AUTH` | `required` \| `off` (default `off`). Any other value fails the boot. |
| `WICKED_CREW_TOKENS` | **Daemon side.** Token file path (default `~/.config/wicked-crew/tokens.json`) — who may call this daemon. Grants a client nothing. |
| `WICKED_CREW_TOKEN` | **Client side.** The bearer the `wicked-crew` CLI sends as `Authorization: Bearer <token>` on every daemon call, `start` and the `mcp` verbs included. One character from the plural above, opposite meaning — see below. |
| `WICKED_CREW_AUTH_CONFIG` | auth.json path (default `~/.config/wicked-crew/auth.json`). |
| `WICKED_CREW_TERMINAL_TRUST` | Required mode only: the trust a person needs to open a terminal on the daemon host, `admin` (default) or `operator`. Any other value fails the boot. See [Terminals](#terminals). |
| `WICKED_CREW_ALLOWED_ORIGINS` | Comma-separated CORS allowlist for required mode (default: any origin). |
| `WICKED_CREW_AUDIT_LOG` | Audit trail path (default `~/.wicked-crew/audit.log`). |

The daemon's readiness line reports the resolved mode:
`WICKED_CREW_READY {"mode":"serve", …, "auth":"required"}`.

### `WICKED_CREW_TOKEN` vs `WICKED_CREW_TOKENS`

They differ by one character and mean opposite things, so they are worth stating side by side:

| | `WICKED_CREW_TOKEN` (singular) | `WICKED_CREW_TOKENS` (plural) |
|---|---|---|
| Whose | the **client's** (the `wicked-crew` CLI) | the **daemon's** |
| Value | a token from `tokens.json` | a **path** to `tokens.json` |
| Effect | sent as `Authorization: Bearer <token>` | decides which tokens the daemon accepts |
| Set it where | the shell you run `wicked-crew start`, `gate`, `mcp`… in | the environment the daemon serves in |

Setting only the plural in a client shell sends no bearer, so **every** verb answers 401. The plural
is **not** accepted as an alias (its value is a path, which would 401 identically, one step further
from the cause): instead, the first 401/403 a bearer-less CLI receives prints one line naming the
variable that was missing, and says the plural is the daemon's token file if it finds it set.

```
$ WICKED_CREW_TOKENS=~/.config/wicked-crew/tokens.json wicked-crew start …
wicked-crew: the daemon requires auth and this CLI sent no bearer — set WICKED_CREW_TOKEN=<token
from your tokens.json>. Note WICKED_CREW_TOKENS (plural, set here) is the DAEMON's token-file path,
not the client's bearer.
launch failed (401): Authentication required: send Authorization: Bearer <token>
```

(The second line is the verb's own failure report, so its shape differs per verb — `start` prints
`launch failed (<status>): …`, `gate` and `status` print `wicked-crew: <verb> failed: <status> …`.
The advice line above it is the same for every verb, and is printed once per process.)
