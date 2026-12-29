# Run a job and inspect its checks

Use this walkthrough with the [named account setup](../README.md#start-with-a-named-account).
It uses a registered Git repository and leaves the change local. The preview
doesn't launch a job. Registration and launch can run agents and incur charges.

## Choose how to connect

| If you want to… | Use |
|---|---|
| Work with a running service | Open Studio or use the REST examples below. `wicked-crew status`, `gate` and `mcp` also connect to the local daemon. |
| Start a service without immediately launching work | `wicked-crew serve`. Set `WICKED_CREW_AUTH=required` for named accounts. |
| Boot a service and start one job | `wicked-crew start --repo billing --workflow bug --problem "Reproduce and fix the duplicate refund"`. Replace `billing` with the registered repository ID. The CLI uses the service's delivery defaults. |
| Boot a service and resume a persisted run | `wicked-crew resume --session RUN_ID` using the original state and port. This command calls the engine directly. |

`start` and `resume` **boot a daemon**. Use them only when another daemon isn't
already serving that database and port. They need the same server environment as
`serve`. With sign-in required, `start` also needs the client bearer for its
launch request. For a running service use `POST /api/v1/runs` to launch.
Inspect the current state before using `POST /runs/:id/resume`. This API
request **can approve a pending gate**. When the job is waiting on a person,
read and answer the gate explicitly. A completed or cancelled job cannot
resume through this endpoint. Check the response's `recovery` action.

### Check that you are talking to the right service

Open a second terminal on the service machine. Set `WICKED_CREW_TOKEN` to your
own bearer through your secret store. This shell function passes the header to
curl through standard input. Keep it in the same shell for the examples below.
For a remote client, change the base URL to your authenticated HTTPS endpoint or
the browser machine's local tunnel.

```sh
crew_api=http://127.0.0.1:7701/api/v1
crew_request() {
  printf 'Authorization: Bearer %s\n' "${WICKED_CREW_TOKEN:?Set your client token}" |
    curl --silent --show-error --fail-with-body --header @- "$@"
}
crew_request "$crew_api/whoami"
crew_request "$crew_api/health"
crew_request "$crew_api/roster"
crew_request "$crew_api/repos"
```

Confirm your actor ID, kind and trust. If you expected a personal identity and
see `local`, check how the daemon was started. Review health warnings and helper
availability before launching. An observer can read shared work. For this
walkthrough use a human operator or administrator.

## Register and preview

Skip registration if the repository is already listed. Otherwise replace
`~/code/billing` with a checkout on the service machine and choose a name.
Registration attempts to launch onboarding. Follow `onboardRunId` if it starts.
A `201` can contain `onboardError` even though `repo` exists. Resolve the named
problem and use `POST /repos/:id/onboard` to retry. The retry returns `runId`.
Wait for the onboarding job to complete.

```sh
crew_request "$crew_api/repos" -H 'Content-Type: application/json' \
  -d '{"name":"billing","rootPath":"~/code/billing"}'
```

Use **`repo.id`** from the response wherever the next examples use `billing`.
A path or clone URL belongs in registration. If you need to remove an unused
registration, `DELETE /repos/:id` leaves the checkout on disk. An active run
or project membership can prevent removal.

Read the catalog, the installed recipe and its built-in human decisions. Check
the launch options before starting the job.

```sh
crew_request "$crew_api/workflows/catalog?v=2"
crew_request "$crew_api/presets/bug"
crew_request "$crew_api/workflows/bug"
crew_request "$crew_api/runs/preview" -H 'Content-Type: application/json' \
  -d '{"repoRef":"billing","workflow":"bug","power":false,"humanConfirm":"all","deliver":"none"}'
```

Expect `posture.power` to be `false`, `posture.humanConfirm` to be `"all"`
and `posture.deliver` to be `"none"`. The preview accepts a strict subset of
launch fields. Leave `problem`, agent choices and waivers out. It previews
the settings Crew will keep. It does not reserve helpers or guarantee a launch.

### Pick the plan

- **Phased** (`power: false`) keeps the requested confirmation policy. The
  built-in `bug` recipe starts with triage, reproduction, a fix and verification.
  The `feature` recipe includes clarification, design, build, adversarial review,
  testing and final review. A gate can apply an automatic check. Only a human
  decision needs your answer.
- **Power** is on by default for eligible presets and plans on a repository.
  One lead can build in checkpointed turns. The engine reassesses the changed
  files and can add review, security checks or acceptance work. Power sets the
  launch's `humanConfirm` to `none`. Inspect `humanConfirmNotice` and any
  `powerNotice`. Workflow decisions, risk holds and the delivery gate can still
  stop work. Tool-only workflows and launches without a repository run phased.
- **Your own workflow** uses catalog steps. Inspect `GET /presets` and save a
  named preset with `PUT /presets/:name` and a `steps` array. Pass
  `If-None-Match: *` to avoid replacing an existing name. For one job you can
  supply a `plan` instead of `workflow`. Check the resolved requirements of
  saved and composed plans. `POST /workflows` is retired and returns `410`.

## Launch and watch

Add a brief to the options you just previewed. This starts real work without
requesting a push. If the job belongs in a project, add the same `projectId`
to the preview and launch so project presets and context apply.

```sh
crew_request "$crew_api/runs" -H 'Content-Type: application/json' \
  -d '{"problem":"Reproduce the duplicated month-end refund with a fixture. Fix the export total and retain the test.","repoRef":"billing","workflow":"bug","power":false,"humanConfirm":"all","deliver":"none"}'
```

On success, save `runId`. If a request times out, check the job list before
trying again. Use `wicked-crew status --run "$run_id"` on the service host
or make these reads. Replace the example value with the returned ID. Read
`/gate` when the job is waiting for a decision.

```sh
run_id='REPLACE_WITH_RUN_ID'
crew_request "$crew_api/runs/$run_id"
crew_request "$crew_api/runs/$run_id/gate"
```

### When there aren't enough helpers

Read `leftOut` for duplicate CLI seats and `preflight.roles` for shortages.
One CLI cannot supply an independent review of its own code through Crew's
full-assurance launch. Different CLI names can still reach one provider. Some
repository plans need a judge distinct from both author and reviewer. A
conditional role may become necessary only after the job starts.

| Answer | What to do |
|---|---|
| `409 stand_in_choice` | No job started. Add or sign in another eligible helper, or have a person explicitly consent by resending the launch with `"standIns":true`. The CLI equivalent is `--stand-ins`. |
| `409 no_usable_helper` | A required role can't be filled even by a stand-in. Add a helper that can do the work. |
| `409 no_independent_reviewer` | Check who made the change. For a review that excludes its authors choose another eligible reviewer. Look at the specific retry options. |
| A running job loses a reviewer | Read its gate. If offered, a person can choose `use_stand_ins` for `job` or `always`. Check the returned setting if you asked to save the preference. |

A stand-in sees the work in a fresh session, with a different model when Crew
can select one. It is labelled. `standInReview: "always"` is continuing consent
for eligible jobs. Review-only jobs, demos and computed evaluations can have
different requirements and refuse stand-ins. **Reduced assurance** permits
self-review when supported. Request it at launch with `"reducedAssurance":true`
or `--reduced-assurance`. It cannot be combined with `standIns`. With sign-in
required, an agent token cannot opt into either exception.

### Answer a gate

Read the open gate's prompt, evidence, `actions` and `assurance`. Use only a
choice it offers. For example, if the test passes on the unfixed code, ask
the builder to make it fail there first. An approval with a note is still an
approval. A rejection can stop the job.

If the gate offers `request_changes`, the following illustrates a body for
`POST /runs/:id/gate`. Replace `ord` and `gateSeq` with the values you just
read. Include `planRev` from the gate when answering a versioned plan.
Approving a chat proposal’s plan requires its version. When sending a
plan back for changes, include its version as well.

```json
{
  "approve": false,
  "action": "request_changes",
  "amend": "Show that the fixture fails on the original export and passes after the fix.",
  "ord": 2,
  "gateSeq": 4
}
```

`409 gate_changed` means you need to read the current gate and reconsider.
If the decision or actions can't be read, wait for the record to become
available. Avoid retrying an approval against a new question.

For a simple, unversioned decision, `wicked-crew gate --run "$run_id"`
**approves**. `--reject` declines and `--amend "text"` supplies a note. Use
Studio or the API for a specific action, version check or consent. A gate
involving an install can need a specific human choice.

### When a check needs attention

Read the failed step before answering. The available actions depend on what
stopped it. In particular, check the reason before approving with a note.

- **Missing judge.** If `rejudge` is offered, check which seats are eligible.
  This retries an unavailable judge. It doesn't reopen an existing verdict.
- **Failed check.** An `operator_judgment` requires a written rationale in
  `amend`. Other checks can still block the job. If you must skip a steering
  rule, use a human operator account and give the reason for each rule.
  At review adjudication, an approval with a note can count as a rule skip.
  Check the proposed action and the audit entry.
- **Power pause.** A failed review or qualifying repository check can return
  work to the builder for up to three handoff attempts in total. A timeout
  or a failure the engine can't separate from a failing base can require a
  decision sooner. A job can still say `executing` while
  `run.session.person_needed` shows a pause.

For a power pause, read `GET /runs/:id/power`. A human operator answers
`POST /runs/:id/power/pause` with `decision` set to `continue`, `continue_high`,
`switch_phased` or `stop`. Include the current `checkpoint` and `at` so a
stale answer returns `409`. An optional `note` records the reason. A snooze
only changes when the item appears on the desk.

## Read the result

```sh
crew_request "$crew_api/runs/$run_id/diff"
crew_request "$crew_api/runs/$run_id/evidence"
crew_request "$crew_api/runs/$run_id/acceptance"
crew_request "$crew_api/audit?runId=$run_id"
```

| Question | Read |
|---|---|
| What changed? | Check `source` on the diff. Crew can read the worktree or, after removal, the committed changes on the run branch. Check `truncated` before looking for the fixture and fix. |
| What actually ran? | The job evidence, assignments, events, judgments, gate answers and exceptions. A change on disk says nothing by itself about correctness. |
| Did acceptance pass? | Inspect the acceptance body, including `gate`, verdict and attribution. HTTP success means the read worked. A missing verdict can be a valid response. |
| Were the rules enforced? | Inspect `conformance`, its claims, denials, enforcement and `guardrailed` result. A gate with no verification is weaker than a check that ran and passed. |
| Who allowed the work to proceed? | Look for `gate.decided` and any exceptions in the audit. Compare the actor with the job requester, reviewer and code host identity. |

This first job used `"deliver":"none"`. Its changes stay on the host. For a
second code job, check that the starting commit includes the reviewed fix.
Opening another job in the same project doesn't copy the first job's edits.

Treat the export as project material. It can contain transcripts, paths and
context from the work. Inspect it before sharing it.

A code-writing step can pass its minimum evidence check simply by leaving a
change. Look for the repository's own build, lint and test commands and
their results. Determine whether any failures were also present on the base
commit. Check who authored, evaluated and judged the result. Even a
repeatable sequence of automated checks can't tell you whether a particular
refund now appears exactly once. That needs a test of the actual example.

### Review an earlier commit

Choose **Review a change** for the registered repository. Enter
`Review commit <full SHA>`, replacing the placeholder with the 40-character
commit ID. Keep delivery off. Use a single target in the request. A pull
request number or branch name can take priority over a commit ID.

Read `GET /runs/:id` and compare `run.session.base_commit` with the full
SHA you requested. A job can start without a matching commit if the checkout
cannot resolve the ID. If the value is missing or different, check the
registered checkout before relying on the review. If the engine refuses a
commit review, choose a branch or pull request at the intended revision.

Check the cited changes against that commit. The reviewer may recommend
rejecting the change. A quality check can still pass if the review backs
that recommendation with evidence.

### QE acceptance and delivery

For a local ledger, Crew looks for `.wicked-qe` under the repository root,
then `.wicked-testing` if only the older directory exists.
`WICKED_QE_LEDGER_DIR` overrides that [lookup](../packages/crew/src/qe/ledger.ts#L79).
Check that you are reading the intended repository and run.

Read the job's `run.session.assurance`. If `required` includes `qe_acceptance`,
Crew checks for a passing verdict attributable to that run before delivery.
A conditional result, another run's pass, a walkthrough alone or an unreadable
ledger won't suffice. `409 qe_acceptance_required` keeps the delivery closed.
The normal remedy is to resolve the findings, rerun the needed check and inspect
the new result. A versioned acceptance read can select `?qeRun=ID` for inspection.

Crew's [preset resolver](../packages/crew/src/core/qe-acceptance-setting.ts#L25)
covers `feature`, `bug`, `migration`, `mcp-server`, `editor-plugin`,
`modernize`, `refactor`, `release` and `scaffold`. For `qe-author-tests`
inspect whether the installed recipe includes an `acceptance` step. Saved
presets can have different required instruments. For any workflow, the
persisted contract and decision determine what will block this delivery.

- A **waiver** reflects the engine's assessment of the actual diff. To require
  the check even on a small change use `"forceQeAcceptance":true` or
  `--force-qe-acceptance` on an eligible launch.
- A **skip** is recorded with its reason. At launch it takes
  `"skipQeAcceptance":{"reason":"…"}` or `--skip-qe-acceptance "reason"`.
  Where a gate offers `skip_qe`, the reason goes in `amend`. With sign-in on,
  only a human operator or admin can make that choice. Skip and force are
  mutually exclusive. A human administrator can turn QE acceptance off for
  the service. That setting supplies a skip reason on applicable launches
  unless the launch explicitly forces the check or supplies a skip.
- A **pass** is an actual verdict. Both a waiver and a skip can permit delivery
  without producing one. An acceptance read and the job's delivery can
  therefore tell different stories.

For a pull request, select `"deliver":"pr"` on an eligible repository job.
When omitted, delivery depends on the workflow, a remote and daemon settings.
Keep the default approval gate or request `"deliverGate":"human"`. Operators,
including automation with operator trust, can answer an ordinary delivery gate.
Standing orders for routine work don't authorize delivery. Crew uses the
service's code host access. Leave merge approval and required branch checks
on the code host.

A freeze (`GET /deliveries/freeze`) holds delivery approvals, including later
delivery of finished work. It doesn't recall a push already made. A job
launched with `"deliverGate":"auto"` has no delivery gate for a freeze to hold.
Crew refuses automatic delivery for workflows that can require QE unless a
permitted skip applies. Don't combine `deliverGate` with `"deliver":"none"`.

### Continue a pull request on another machine

Give the next Crew the same repository and permission to update its branch.
Pass along the open GitHub pull request, what was checked and what still needs
work. Check `GET /health` for `capabilities.revisesPr`. A fresh
`POST /runs` on the receiving service can use this body, replacing the sample
repo ID and pull request number.

```json
{
  "problem": "Extend the refund fixture to cover a leap year.",
  "workflow": "bug",
  "repoRef": "billing",
  "revisesPr": 42,
  "deliver": "pr",
  "deliverGate": "human"
}
```

Crew resolves the existing pull request's head branch. Closed requests and
forks are ineligible. Check which project, helpers and rules apply on the
receiving service. This creates a job there. The earlier job, pending
decisions and chat stay on the original service. The complete two-installation
journey is [not tried yet](whats-tested.md).

## Review a presentation before exporting

Give Studio the brief, source material and intended audience. For example,
ask for three slides explaining how the revised refund total was calculated.
Use Interactive's editor in Studio for direct changes. A request to draft
or restructure the content can send a job to Crew. Check for a saved version
after that job finishes. A draft announcement alone is insufficient.

1. Choose the version and request the reviews you need. The review roles cover
   intent (`match`), accessibility (`a11y`), copy (`copy`) and quality (`qe`).
   Compare the actual slides with the source figures as well.
2. Check each verdict's version. The API returns each reviewer's latest
   verdict **at or before** the requested version. For example, a copy
   review of version 2 can appear with an accessibility review of version 4.
   If you're sharing version 4, ask for a fresh copy review.
3. Read `state`, `findings` and `by.evaluator`. A stand-in can use another model
   on the author's seat. It doesn't count as an independent evaluator.
   Missing or inconclusive checks need attention. A draft may still arrive
   when Crew couldn't run its document checks.
4. After the last correction, confirm that the saved version and the
   version you're exporting match. Interactive produces the export.

For the example above, replace the project and document IDs and choose the
saved version you intend to inspect. Use the [request helper](#check-that-you-are-talking-to-the-right-service).

```sh
crew_request "$crew_api/projects/billing/interactive/docs/refunds/checks?version=4"
```

The [checks response](../packages/crew/src/interactive/doc-checks-routes.ts#L215)
can also include the document check for that version and notes inherited
from an earlier version. Read `notes.from_version` before relying on the notes.

## Projects and requirements

Attach repositories to a project in Studio or as a human operator with
`POST /projects/:id/members` and a body such as
`{"kind":"crew.repo","ref":"billing"}`. Check the saved membership before
launching with `projectId`.

- `GET /projects/:id/graph` reports index state. Onboarding can trigger a
  refresh. Use `POST /projects/:id/graph/refresh` to index members explicitly.
  Allow time for every repository.
- `GET /projects/:id/graph/search?name=refund` and
  `GET /projects/:id/graph/blast-radius?name=refund` group results by
  repository. A shared graph doesn't prove a dependency across repositories.
  Look at `/graph/boundaries` for possible links. Check whether a job used the
  project graph or fell back to a single repository.
- For `domain-extraction`, send `domainScope` with an `intent` describing
  the behavior to map. Preview first to inspect the matched scope. The CLI
  uses `--problem` for this scope. Read `GET /repos/:id/requirements` and
  resolve disputed claims with `POST /repos/:id/requirements/rulings`. A
  registered repository with no model yet can return `notGenerated`.

## Memory and rules

Crew can collect evidence from operator decisions, review findings and
repository checks. A flaky retry by itself doesn't become a proposed lesson.
At the end of an eligible job, a helper that neither led nor built the work
can propose up to five lessons. If no such helper is available, the job can
end without a proposal. Check `GET /runs/:id/learnings`.

Review the proposed words and scope. Approval of a memory or rule proposal
requires a person when authentication is on. A memory supplies context. A rule
can require a check. Use the [actor guide](auth.md#non-human-actors) to keep
approval distinct from proposing or declining.

**Check where the note can be recalled.** In a pending memory proposal,
look for the project and repository in its facets. With neither restriction,
an approved note can enter briefs for other projects. Editing its text
alone preserves the same reach.

For a project note in Studio, open **Governance → Memory**. From the **⋯**
menu (**More for memory**), choose **Add a memory…** and select the project
under **Recall it on** before **Add and approve**. For **Add with chat** in
the same menu, select the notes to propose. Open **Choose a project**
and pick one active project or **Every project** for all selected notes.
Choose **Propose for review**, then open **Memory → Proposed**.
Check **Can be recalled after approval** on each note. To limit a note to
a repository, use **Add a memory… → Only on this repository** instead.

Eligible named workflow launches and chats can recall up to eight approved
lessons. Repository and project restrictions apply before ranking. If a store
can't be read, a job can still start without its recalled lessons. Don't rely
on the same automatic brief for a free-text launch, a supplied plan or a
scheduled job. `WICKED_CREW_RUN_LEARNINGS` selects `distill` (default),
`extract` (without the distilling agent) or `off`.

To check whether a lesson helped, open the next job’s brief. Find the
specific approved wording and inspect the result it should change, such as
a regression test for the export total. Approval alone only shows what was
saved. A matching result alone can't tell you what the helper was given.

For the [service and storage layout](architecture.md), follow the job from
Studio to the worker and back. To share approved memories across separate installations, see
[which records the team shares](auth.md#which-records-the-team-shares).
For the limits of each check see [what's tested](whats-tested.md).

[Back to Crew](../README.md)
