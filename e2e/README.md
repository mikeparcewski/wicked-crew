# Check a running Studio session

Start with the [job walkthrough](../docs/running-jobs.md) for a named
account and a chance to preview the request. The scripts here are developer
diagnostics. Some of them boot services, launch paid work, create files or
open a browser. Read the selected script and use a disposable workspace.

## Browser checks

`insight_rail_test.py` and `burn_cov_test.py` use Python Playwright and
Chromium. They open Studio, read the roster, select Claude Code entries
and submit a live `POST /runs`. Configure a usable Claude seat first.
The scripts send JSON without a bearer token. Use an isolated local test
service compatible with that client. Keep authentication on for shared
services and use the signed-in walkthrough there.

Set `STUDIO_URL` to Studio’s origin (default `http://127.0.0.1:4200`) and
`CREW_API` to the **same service’s** API base (default
`http://127.0.0.1:7701/api/v1`). For a bundled Studio, the two URLs can
share the daemon’s origin. Start with the browser open for live events.

| Script | Inspect |
|---|---|
| `insight_rail_test.py` | The session navigation and the panels its selectors can open. |
| `burn_cov_test.py` | Usage displayed on a job and the coverage dialog. |

Read the job status alongside the printed report and screenshots in
`e2e/shots/`. A missing panel may mean the selector is stale. A screenshot
by itself does not establish that the job completed or passed its checks.
Review images for private project information before sharing them.

## Other diagnostics

- `acp-probe.mjs` spawns the adapter you name and sends an ACP session
  prompt. It needs that adapter and its own provider access. It exercises
  a different path from a governed Crew job.
- `group-attach-e2e.mjs` and the two `steering_landing` scripts use a
  local test service. Check their build paths, ports and state setup first.
- `project_model_e2e.mjs` and the `interactive_` scripts include Interactive
  integration experiments. Check the sibling checkout and whether the chosen
  mode uses a real helper before running one.
- See [Studio](https://github.com/mikeparcewski/wicked-studio) for the
  standalone browser application and [test scope](../docs/whats-tested.md)
  for the evidence attached to specific Crew features.

## `corpus/` — the INTERNAL evals corpus (five wicked repos at pinned tags)

`corpus/wicked-internal-corpus.json` is a **constant**: five wicked repos (estate, garden, crew,
studio, interactive), each at a pinned prior release tag with the commit it resolved to and an
ACTION window (`action_window_from_tag..tag`, ≥ 50 commits, capped at 180 days) of real dev
actions behind it. Our doctrine rules (plane boundaries, event grammar, storage doctrine) apply
to these repos — the point of the corpus; third-party repos structurally cannot exercise them.
For testing the evals machinery and our own doctrine only — never shipped in the product (a
user evals their OWN policies and memories against their OWN actions). Moving a tag is a
deliberate PR: edit `tag`, re-pin, commit. `scripts/evals-internal-corpus.mjs` owns it:

```
npm run evals:corpus:check                                   # tags still resolve to the pinned shas (fail closed)
npm run evals:corpus:pin                                     # re-resolve shas + windows after a deliberate tag move
node scripts/evals-internal-corpus.mjs materialize <dir>     # git archive each tag → <dir>/<repo>@<tag>/
node scripts/evals-internal-corpus.mjs samples <dir>         # one EvalSample per window commit → <dir>/samples.json
node scripts/evals-internal-corpus.mjs run <dir>             # ingest the doctrine seed + rules eval (needs wicked-core)
```

Every mode reads the sibling checkouts (`--source-root <dir>`, default `$WICKED_SOURCE_ROOT` or
this repo's parent) READ-ONLY and refuses to derive anything from a checkout whose shas do not
match the pin — or whose history is SHALLOW (`git rev-parse --is-shallow-repository`, a
`$GIT_DIR/shallow` file): a depth-1 clone can resolve both pinned tags while the commits between
them are missing, so `samples` also checks each window's derived commit and sample counts against
the pin's `commits` — or that carries git REPLACEMENT refs (`refs/replace/*`, refused by name as
`replace-refs-present`: a replacement rewrites what a window commit says while its parents, both
tag shas and `rev-list --count` stay exactly the pin's; every git the script runs is additionally
replacement-blind, `--no-replace-objects` + `GIT_NO_REPLACE_OBJECTS=1`, so a pin is derivable from
the immutable history alone). Samples are `good` by default (released commits); `corpus/known-bad.json` is the
team's allowlist of commits that ARE bad behavior — `samples` fails closed on a stale entry AND
on a missing or malformed allowlist file (`--known-bad` must name a file whose `samples` is the
keyed map; `{"samples": {}}` is the empty allowlist). Every sample is validated by the route's
own zod schema (`packages/crew/src/api/eval-sample.js` — shared, no mirror). The derivation pins
its complete git configuration (no rename detection, tree order, UTF-8, no signature lines) and
reads touched paths NUL-delimited, never trimmed, so the same pin yields the same bytes on every
machine and a filename keeps its exact spelling; publication is atomic (tmp+rename under a lock,
one `generation` per publication). `materialize` only ever removes or writes direct, non-symlink
children of its root's realpath, pins the operator's git attributes away for the archive and
verifies the extracted tree against `git ls-tree` (an un-overridable `export-ignore` is a named
refusal); it holds `.materialize.lock` for the whole step, extracts + verifies every repo into a
staging dir beside its destination and swaps the trees in only after ALL verified, keeping every
`.prev` backup until the receipt is published — a failed repeat leaves the previous trees and
`materialized.json` intact, a failed first run leaves no receipt, and a failure DURING the swap or
the receipt write is rolled back (every destination restored byte-identical, the previous receipt
restored only after that complete rollback; if the rollback itself fails every receipt is removed
and the error names both faults). The receipt is INVALIDATED before the first tree moves — an
in-progress marker (`.materialize.inprogress-<generation>`) is published and the previous
`materialized.json` moved aside — so a process killed between two renames leaves incomplete trees
beside NO receipt; every start inspects the root and repairs a torn swap (the `.prev` trees rolled
back, staging / marker / previous receipt removed, nothing trusted until the run publishes),
finishes a torn cleanup, sweeps stale staging; a consumer reads the receipt through
`readMaterializeReceipt(dir, pin)`, which refuses a damaged root by name with `materialize <dir>`
as the repair and trusts a receipt only as the materialization OF the selected pin: `pin_hash` and
a well-formed `generation` present and the pin's, `repos[]` exactly the pinned repos at their tag
and sha, and every `path` the real directory `<root>/<repo>@<tag>` — present, not a symlink, a
directory, realpath-equal (a foreign path, a link, a plain file, a missing identity or an extra /
missing repo is a named refusal, never "clean"). A `tar` that fails or cannot be spawned during
extraction is a tool failure (exit 1), not a usage error. `run` verifies `samples.meta.json`
against `samples.json` and the selected pin before the engine is probed, resolves the engine ONCE
with exec's own search semantics (every `PATH` entry in order, an EMPTY entry being the cwd,
`PATHEXT` on Windows, an executable regular file required — only true absence, ENOENT / ENOTDIR,
is the exit-zero SKIP; a lookup that fails any other way, `stat` EACCES on a PATH directory or
EIO, is a tool failure naming syscall, errno and candidate, because which file a spawn would run
cannot be determined) and spawns THAT absolute path for every call — the file hashed into the
provenance is the file that ran; every later spawn is checked for a spawn ERROR before its output
is read, so an engine removed (ENOENT) or made non-executable (EACCES) after the probe is a tool
failure naming the step, errno and executable, never a TypeError — stages exactly those samples in a fresh private temp dir, verifies the
engine's report before publication (exactly one row per staged sample, engine verdicts, `fired`
arrays, every row consistent with its sample's kind — `expected` deny/allow by kind, never `gap`
on a good sample or `false_positive` on a bad one, `fired` non-empty iff a blocking verdict fired —
a summary that is the rows' tally, `degraded` present, `rule_coverage` absent or well-formed AND
reconciled with the rows: no id both fired and unexercised, `exercised` at least the distinct ids
the rows' `fired` name (the engine counts every rule any claim fired, blocking or not, so it may
exceed but never undercut), no duplicate unexercised id, `recall_only` a non-negative integer when
present — an empty, partial, impossible or contradictory report is a named tool failure),
stamps every result row with its sample's `payload_hash`, and publishes `report.json` + `report.meta.json` as
one verifiable generation (`report_sha256` + shared `generation`) with complete provenance:
engine version + build identity (realpath + sha256 of the executable actually spawned, hashed
again after the run), the rule-snapshot identity
(`rules_identity.method` says how it was derived), `pin_hash`, `samples_hash`. The corpus
identity a run carries is `evals:wicked-internal@<pin_hash>` + the `samples_hash` written to
`samples.meta.json`. See [the corpus tool](../scripts/evals-internal-corpus.mjs) for its inputs and checks.
