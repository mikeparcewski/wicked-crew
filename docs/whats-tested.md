# What Crew tests

**Checked on this release** means we ran it on the build you install. **Tested** means automated tests exercise the behavior. **Not tried yet** means it is built and we haven’t run it in this setup. **Beta** means it works with known rough edges.

No entry here claims a release pass. Each test link opens the case for the named behavior. Tests can substitute an agent, data source, code host, clock or system service. Some integration tests require an extra dependency. Source links show how Crew connects the parts. An individual check cannot establish that your whole setup has run.

[Run a job](running-jobs.md) · [Team access](auth.md) · [Data sources and apps](data-sources.md) · [Campaign limits](campaign-budgets.md)

- [Start the service](#start-the-service)
- [Choose identities and a place to work](#choose-identities-and-a-place-to-work)
- [Choose helpers and resume a conversation](#choose-helpers-and-resume-a-conversation)
- [Preview and start a job](#preview-and-start-a-job)
- [Decide whether a review is independent](#decide-whether-a-review-is-independent)
- [Answer a gate](#answer-a-gate)
- [Check acceptance and the evidence](#check-acceptance-and-the-evidence)
- [Deliver or continue work](#deliver-or-continue-work)
- [Draft, edit and review a document](#draft-edit-and-review-a-document)
- [Work with data, apps and issue trackers](#work-with-data-apps-and-issue-trackers)
- [Map a project and reuse decisions](#map-a-project-and-reuse-decisions)
- [Share records and control a campaign](#share-records-and-control-a-campaign)
- [Speak to Studio](#speak-to-studio)

## Start the service

| What you can check | Status | Evidence |
|---|---|---|
| `version` reports the local installation without consulting a daemon. | Tested | [version report](../packages/crew/tests/cli-status-version.test.ts#L227) |
| `status` can return a job list and still warn on standard error about a missing skill. | Tested | [warning output](../packages/crew/tests/cli-status-version.test.ts#L166) |
| The default listener uses IPv4 loopback with authentication off. | Tested | [service defaults](../packages/crew/tests/bind-host.test.ts#L103) |
| A wildcard listener requires authentication and a registered token. | Tested | [wildcard checks](../packages/crew/tests/bind-host.test.ts#L35) · [related test](../packages/crew/tests/bind-host.test.ts#L43) · [related test](../packages/crew/tests/bind-host.test.ts#L48) |
| Crew refuses setup when a simulated inspection reports a hosted or non-HTTPS endpoint. | Tested | [cluster setup](../packages/crew/tests/cluster-setup.test.ts#L152) |
| Generate a LaunchAgent with a custom port and omit the token value. The test records the launch command. | Tested | [Mac service](../packages/crew/tests/cli-service.test.ts#L285) |
| Generate a systemd user unit and record the enable and restart commands. | Tested | [Linux service](../packages/crew/tests/cli-service.test.ts#L344) |
| An incompatible skills generation can block launch and onboarding with `garden_required`. | Tested | [Garden check](../packages/crew/tests/skills-garden-floor-boot.test.ts#L213) |
| Publishing a newer qualifying Garden generation clears the finding. | Tested | [boot refresh](../packages/crew/tests/skills-garden-floor-boot.test.ts#L158) |
| Publish a read-only snapshot of enabled skills and switch the current generation. | Tested | [skill snapshot](../packages/crew/tests/skills-store.test.ts#L280) |
| Health can report `ok` while a missing base skill still blocks launch. | Tested | [base skill](../packages/crew/tests/skills-base-skill.test.ts#L346) |
| Use a bus beside the job database by default. A specified bus file must be named `bus.db`. | Tested | [bus location](../packages/crew/tests/interactive-bus-location.test.ts#L22) · [related test](../packages/crew/tests/interactive-bus-location.test.ts#L36) · [related test](../packages/crew/tests/interactive-bus-location.test.ts#L51) |
| On a compatible engine, use one bus for the service and engine. Honor an explicit `--bus-db`. | Tested | [event bus](../packages/crew/tests/integration/bus-handoff-e2e.test.ts#L218) · [related test](../packages/crew/tests/integration/bus-handoff-e2e.test.ts#L255) |
| If the selected bus cannot open, the daemon can still serve requests and report a warning. | Tested | [unavailable bus](../packages/crew/tests/integration/bus-handoff-e2e.test.ts#L271) |
| A waiting resume checks the drain again before running. | Tested | [maintenance](../packages/crew/tests/c5-lifecycle.test.ts#L118) |
| Install Crew and finish a first job on a native Linux or WSL2 worker cluster. | Not tried yet | [service startup](../packages/crew/src/cli/index.ts#L334) |

## Choose identities and a place to work

| What you can check | Status | Evidence |
|---|---|---|
| Team mode requires sign-in even when the authentication setting says off. | Tested | [team profile](../packages/crew/tests/auth.test.ts#L42) |
| Reading jobs, starting work and changing settings have different access requirements. | Tested | [trust levels](../packages/crew/tests/auth.test.ts#L235) |
| The token API returns the bearer on creation and it works immediately. | Tested | [token creation](../packages/crew/tests/integration/auth-tokens.test.ts#L111) |
| Revocation denies the next request and closes sockets that used that token. | Tested | [revocation](../packages/crew/tests/integration/auth-tokens.test.ts#L153) · [related test](../packages/crew/tests/integration/auth-tokens.test.ts#L310) |
| The token API refuses to revoke its last administrator. | Tested | [last admin](../packages/crew/tests/integration/auth-tokens.test.ts#L171) |
| Opting human operators into terminal access still excludes observers and agents. | Tested | [terminal access](../packages/crew/tests/terminal-admin.test.ts#L92) |
| With sign-in on, a chat history entry is visible to its opener. Local mode shares one view. | Tested | [history](../packages/crew/tests/chat-history-attachments.test.ts#L256) |
| The job list distinguishes a shared job from the opener’s internal chat job. | Tested | [job list](../packages/crew/tests/chat-path-run-privacy.test.ts#L166) |
| Listeners share team changes. A private chat decision reaches its opener. | Tested | [live updates](../packages/crew/tests/shared-changes.test.ts#L136) |
| A remote teammate starts a Studio chat through your HTTPS proxy or loopback tunnel and receives updates. | Not tried yet | [browser connection](../packages/crew/src/cli/bind-host.ts#L35) |
| Signing in through your own OpenID Connect provider with your claim mapping. | Not tried yet | [identity provider](../packages/crew/src/api/auth.ts#L520) |

## Choose helpers and resume a conversation

| What you can check | Status | Evidence |
|---|---|---|
| Save several configurations for one CLI and use a named seat. | Tested | [seat settings](../packages/crew/tests/managed-seats.test.ts#L13) |
| Two instances of one CLI count as one helper in the standard launch filter. | Tested | [duplicate seats](../packages/crew/tests/seat-login.test.ts#L56) · [source](../packages/crew/src/api/routes.ts#L4272) |
| Leave OpenCode out of the default roster when another helper can work. Keep it available when it is the only eligible helper. | Tested | [default roster](../packages/crew/tests/opt-in-seats.test.ts#L9) · [related test](../packages/crew/tests/opt-in-seats.test.ts#L12) |
| Choosing OpenCode in chat includes it when that job starts. | Tested | [explicit selection](../packages/crew/tests/chat-job-opt-in-seats.test.ts#L144) |
| With sign-in required, a human operator can control their own Codex login terminal. A different operator and an agent with the same ID cannot. | Tested | [terminal ownership](../packages/crew/tests/terminal-admin.test.ts#L125) |
| Pi login normally refuses a human operator and accepts an administrator. The test substitutes the terminal. | Tested | [Pi login permissions](../packages/crew/tests/terminal-admin.test.ts#L137) |
| Closing a simulated Pi sign-in after login saves its result for the matching session. | Tested | [completed login](../packages/crew/tests/seat-container-login-route.test.ts#L298) |
| Closing the same dialog too early reports that nothing was saved. | Tested | [unfinished login](../packages/crew/tests/seat-container-login-route.test.ts#L315) |
| Complete each provider’s sign-in on the intended service host and run a real unit with that helper. Check browser callbacks from the machine you’ll use. | Not tried yet | [login location](../packages/crew/src/api/seat-container-login.ts#L75) |
| Forward a recognized sign-in address to a waiting host login using a simulated callback. | Tested | [sign-in callback](../packages/crew/tests/seat-login-callback.test.ts#L231) |
| A simulated expired Claude login overrides a positive status report in the host probe. | Tested | [host probe](../packages/crew/tests/seat-probe.test.ts#L413) |
| The reported tool checks depend on the CLI and scope. This test compares policy choices. | Tested | [seat modes](../packages/crew/tests/seat-governance.test.ts#L46) |
| Change the lead within an existing conversation after a completed answer. | Tested | [lead change](../packages/crew/tests/chat-lead-changes.test.ts#L12) |
| Resume a conversation with its original lead and history, or report the missing lead. | Tested | [restart](../packages/crew/tests/chat-resume.test.ts#L95) · [related test](../packages/crew/tests/chat-resume.test.ts#L133) |
| Recovery restores the chat run to its original opener. | Tested | [ownership](../packages/crew/tests/chat-run-recovery.test.ts#L45) |
| A job review stays out of an unrelated follow-up in the same chat. | Tested | [review context](../packages/crew/tests/chat-review-route.test.ts#L309) |

## Preview and start a job

| What you can check | Status | Evidence |
|---|---|---|
| Register a remote repository and receive an onboarding run ID from the test adapter. | Tested | [registration](../packages/crew/tests/repos-registration.test.ts#L78) |
| A local repository can register successfully when launching onboarding fails. | Tested | [onboarding error](../packages/crew/tests/repos-registration.test.ts#L36) |
| Compare checks on the job cards with checks in their composed plans. | Tested | [catalog](../packages/crew/tests/catalog-v2.test.ts#L77) |
| An unsupported preview field such as `problem` returns an error without starting work. | Tested | [preview fields](../packages/crew/tests/launch-posture.test.ts#L230) |
| The preview identifies the phase confirmations a power launch would drop. | Tested | [preview result](../packages/crew/tests/launch-posture.test.ts#L202) |
| An eligible repository preset starts in power mode by default. A phased override can keep all confirmations. | Tested | [power defaults](../packages/crew/tests/power-launch.test.ts#L68) · [related test](../packages/crew/tests/power-launch.test.ts#L87) |
| A launch without a repository reports why it uses phases. | Tested | [phased fallback](../packages/crew/tests/power-launch.test.ts#L98) |
| A start request can use the CLI’s client bearer. | Tested | [client identity](../packages/crew/tests/cli-start-bearer.test.ts#L95) |
| Using a freshly installed CLI and signed-in agents to start, stop and resume your own job. | Not tried yet | [launch and resume](../packages/crew/src/cli/index.ts#L770) · [source](../packages/crew/src/cli/index.ts#L835) |

## Decide whether a review is independent

| What you can check | Status | Evidence |
|---|---|---|
| A resolved commit goes to a supporting engine with delivery off. An unresolved ID can leave the review without a pinned base. | Tested | [Commit selection](../packages/crew/tests/review-change-launch.test.ts#L333) · [Missing commit](../packages/crew/tests/review-change-launch.test.ts#L358) |
| The different-model picker stops if it cannot identify the author’s model or select a distinct one. | Tested | [model choice](../packages/crew/tests/review-models.test.ts#L23) |
| Reject a request that specifies both a plan and a workflow. | Tested | [plan inputs](../packages/crew/tests/plan-approval-gate.test.ts#L129) |
| When all available seats worked on the change, a review can require a reduced-assurance retry. | Tested | [author conflict](../packages/crew/tests/launch-posture.test.ts#L359) |
| A short roster can return `409 stand_in_choice` without creating a job. | Tested | [short roster](../packages/crew/tests/integration/reduced-assurance-launch.test.ts#L166) |
| Typing `--stand-ins` as the brief does not count as consent. Passing it as an option does. | Tested | [CLI option](../packages/crew/tests/cli-start-stand-ins.test.ts#L10) |
| Reopen the job card and apply a person’s consent to the revised job. | Tested | [chat choice](../packages/crew/tests/stand-in-chat-launch.test.ts#L159) · [related test](../packages/crew/tests/stand-in-chat-launch.test.ts#L183) |
| Ask again after the required checks or the consented brief change. | Tested | [plan changes](../packages/crew/tests/stand-in-chat-launch.test.ts#L329) · [related test](../packages/crew/tests/stand-in-chat-launch.test.ts#L408) |
| Only a person can save continuing consent. Later eligible launches can inherit it. | Tested | [standing choice](../packages/crew/tests/stand-in-launch.test.ts#L228) · [related test](../packages/crew/tests/stand-in-launch.test.ts#L400) |
| Consent cannot fill a role when no suitable helper exists. | Tested | [missing capability](../packages/crew/tests/stand-in-launch.test.ts#L246) |
| Combining reduced assurance and stand-ins returns an error. | Tested | [mutual exclusion](../packages/crew/tests/stand-in-launch.test.ts#L320) |
| The reduced-assurance run records the creator seat as evaluator and labels the result. | Tested | [self-review](../packages/crew/tests/integration/reduced-assurance-launch.test.ts#L185) |
| An agent can launch with the checks intact. It cannot request reduced assurance or skip QE. | Tested | [operator limits](../packages/crew/tests/people-waive-checks.test.ts#L137) · [related test](../packages/crew/tests/people-waive-checks.test.ts#L157) |

## Answer a gate

| What you can check | Status | Evidence |
|---|---|---|
| Send a request for changes with a note and record the decision in the audit. | Tested | [request changes](../packages/crew/tests/gate-arms.test.ts#L163) |
| An approved plan edit reaches the engine as `edit_plan` with the supplied plan. | Tested | [edited plan](../packages/crew/tests/plan-approval-gate.test.ts#L156) |
| Compare completion and step records across 100 identical launches with a substitute engine. This tests repeatability of the recorded steps. | Tested | [repeated run](../packages/crew/tests/integration/gate-determinism.test.ts#L134) |
| A chat plan requires a version-bound answer. The engine can refuse a stale plan. | Tested | [plan version](../packages/crew/tests/catalog-v2-routes.test.ts#L89) · [related test](../packages/crew/tests/catalog-v2-routes.test.ts#L103) |
| Decline a decision naming a different or indeterminate gate. | Tested | [gate number](../packages/crew/tests/gate-ord-route.test.ts#L142) · [related test](../packages/crew/tests/gate-ord-route.test.ts#L166) |
| A stale `gateSeq` returns `409 gate_changed` even at the same step. | Tested | [reopened gate](../packages/crew/tests/gate-seq.test.ts#L73) |
| Record the client and the operator’s choice. | Tested | [decision record](../packages/crew/tests/gate-attribution.test.ts#L47) |
| An agent can submit a plain approval without invoking an exception. | Tested | [ordinary approval](../packages/crew/tests/gate-rule-check.test.ts#L229) |
| An agent may decline an install. An installation consent gate requires a person to approve it. | Tested | [install consent](../packages/crew/tests/integration/host-program-human-only.test.ts#L189) · [related test](../packages/crew/tests/integration/host-program-human-only.test.ts#L216) |
| A worker or standing order cannot grant stand-in consent at a gate. | Tested | [stand-in gate](../packages/crew/tests/stand-in-launch.test.ts#L527) |
| Offer another attempt when the judge was unavailable and an eligible seat exists. A prior verdict doesn't get a retry. | Tested | [judge availability](../packages/crew/tests/gate-rejudge.test.ts#L82) · [related test](../packages/crew/tests/gate-rejudge.test.ts#L96) |
| An operator judgment needs a rationale and cannot override another check’s refusal. | Tested | [operator judgment](../packages/crew/tests/gate-operator-judgment.test.ts#L48) · [related test](../packages/crew/tests/gate-operator-judgment.test.ts#L140) |
| Record the reasons for skipped rules. A seat or standing order cannot choose that exception. | Tested | [rule exception](../packages/crew/tests/gate-rule-check.test.ts#L329) · [related test](../packages/crew/tests/gate-rule-check.test.ts#L339) |
| At review adjudication an approval with a note can skip rules. This requires a person and records the reason. | Tested | [approval with a note](../packages/crew/tests/gate-rule-check.test.ts#L184) · [related test](../packages/crew/tests/gate-rule-check.test.ts#L198) |
| Report a pause on an executing job. Refuse a stale answer and accept one naming the open checkpoint. | Tested | [power pause](../packages/crew/tests/power-routes.test.ts#L102) · [related test](../packages/crew/tests/power-routes.test.ts#L260) · [related test](../packages/crew/tests/power-routes.test.ts#L279) |
| A snooze survives a restart up to its expiry time. | Tested | [snooze](../packages/crew/tests/desk-snoozes.test.ts#L71) |
| An intake order can clear an intake question while a delivery question stays open. | Tested | [standing order](../packages/crew/tests/standing-orders-journey.test.ts#L107) |

## Check acceptance and the evidence

| What you can check | Status | Evidence |
|---|---|---|
| A saved preset’s own instruments determine whether it requires QE acceptance. | Tested | [saved preset](../packages/crew/tests/qe-acceptance-setting.test.ts#L58) |
| The `qe-author-tests` card reflects the installed recipe’s acceptance step. | Tested | [test-writing job](../packages/crew/tests/catalog-v2.test.ts#L101) |
| A person can turn QE acceptance off. The setting supplies a skip unless a launch already skips or forces the check. | Tested | [service setting](../packages/crew/tests/qe-acceptance-setting.test.ts#L77) · [related test](../packages/crew/tests/qe-acceptance-setting.test.ts#L301) |
| Reject a blank skip reason or a request to skip and force the same check. | Tested | [conflicts](../packages/crew/tests/delivery-assurance.test.ts#L457) |
| Report the missing ledger path and an unsatisfied result. | Tested | [missing ledger](../packages/crew/tests/qe-acceptance.test.ts#L108) |
| Missing required acceptance blocks both a delivery approval and a gated resume. | Tested | [missing verdict](../packages/crew/tests/delivery-assurance.test.ts#L220) · [related test](../packages/crew/tests/delivery-assurance.test.ts#L231) |
| A walkthrough alone cannot substitute for a passing verdict attributed to the job. | Tested | [walkthrough](../packages/crew/tests/delivery-assurance.test.ts#L269) |
| A conditional result does not count as a pass. | Tested | [conditional verdict](../packages/crew/tests/qe-acceptance.test.ts#L209) |
| A pass attributed to the job permits approval and names the reviewer. | Tested | [attributed pass](../packages/crew/tests/delivery-assurance.test.ts#L247) |
| A waiver based on the change can permit approval without a verdict and records why. | Tested | [waiver](../packages/crew/tests/delivery-assurance.test.ts#L373) |
| The delivery response identifies an operator’s skip and reason. | Tested | [skip](../packages/crew/tests/delivery-assurance.test.ts#L382) |
| A positive `guardrailed` result requires readable, undenied claims and verified enforcement. | Tested | [conformance](../packages/crew/tests/qe-conformance.test.ts#L193) |
| Export the job, its ordered steps and event trail. | Tested | [evidence bundle](../packages/crew/tests/integration/evidence-export.test.ts#L130) |

## Deliver or continue work

| What you can check | Status | Evidence |
|---|---|---|
| Run and campaign views agree on `deliver: none` while a changed worktree still exists. | Tested | [local job](../packages/crew/tests/integration/delivery-none-launch-e2e.test.ts#L168) |
| Turning off phase confirmations leaves the default delivery gate in place. | Tested | [gate defaults](../packages/crew/tests/deliver-route.test.ts#L136) · [related test](../packages/crew/tests/deliver-route.test.ts#L150) |
| A workflow that requires QE cannot use automatic delivery with the check still required. | Tested | [automatic delivery](../packages/crew/tests/qe-acceptance-setting.test.ts#L241) |
| Restore the latest freeze from events, refuse approval during a freeze and allow it after thaw. | Tested | [freeze](../packages/crew/tests/delivery-freeze.test.ts#L55) · [related test](../packages/crew/tests/delivery-freeze.test.ts#L142) |
| Push a branch to a local Git remote using a substitute model and simulated GitHub CLI. | Tested | [local remote](../packages/crew/tests/integration/deliver-e2e.test.ts#L256) |
| Deliver a previously local result in the same simulated setup. | Tested | [later delivery](../packages/crew/tests/integration/deliver-e2e.test.ts#L311) |
| Start a revision on the head branch of an open pull request and retain the reference for retry. | Tested | [revision](../packages/crew/tests/deliver-revision.test.ts#L174) |
| Reject a merged request, fork or unusable head for revision. | Tested | [eligibility](../packages/crew/tests/deliver-revision.test.ts#L58) |
| Continue an open GitHub pull request on a second installation with its own identities, queue and review rules. | Not tried yet | [handoff](../packages/crew/src/api/routes.ts#L4552) |

## Draft, edit and review a document

| What you can check | Status | Evidence |
|---|---|---|
| A document event starts work only on the matching bus in a two-subscriber test with substitute engines. | Tested | [local events](../packages/crew/tests/interactive-bus-location.test.ts#L109) |
| Select a compatible Interactive executable on `PATH` or fall back if the first match is out of range. The test skips native Windows. | Tested | [bridge selection](../packages/crew/tests/interactive-bridge-spec.test.ts#L155) · [source](../packages/crew/src/interactive/bridge-pool.ts#L213) |
| A failing document check records the failure and suppresses `draft.completed`. | Tested | [draft checks](../packages/crew/tests/interactive-draft-events.test.ts#L977) |
| A draft can still be announced with a warning when Crew cannot repeat its check. | Tested | [unverified draft](../packages/crew/tests/interactive-draft-events.test.ts#L1147) · [source](../packages/crew/src/interactive/draft-events.ts#L1371) |
| For a tracked attempt the announcement and the saved version are separate events. | Tested | [version created](../packages/crew/tests/interactive-draft-events.test.ts#L2467) |
| A structural edit can start one job for that version. Replaying the same handoff does not start another. | Tested | [structural edit](../packages/crew/tests/interactive-edit-events.test.ts#L472) · [related test](../packages/crew/tests/interactive-edit-events.test.ts#L665) |
| One theme job validates the result, sends it back through the test adapter and announces a version. | Tested | [theme](../packages/crew/tests/interactive-theme-events.test.ts#L296) |
| Read the requested version and deduplicate its list of reviewers. | Tested | [review request](../packages/crew/tests/interactive-review-events.test.ts#L54) |
| Identify creator seats. An independent review can stop if all seats contributed or authorship is unavailable. | Tested | [author check](../packages/crew/tests/interactive-review-events.test.ts#L199) · [related test](../packages/crew/tests/interactive-review-events.test.ts#L621) |
| The substitute review records both model IDs and discloses its type. | Tested | [stand-in model](../packages/crew/tests/interactive-review-events.test.ts#L697) |
| A checks response can include earlier verdicts. Compare each verdict’s version with the one you plan to export. | Tested | [version history](../packages/crew/tests/interactive-review-events.test.ts#L789) |
| A verdict with an excluded seat or unknown author does not report an independent evaluator. | Tested | [reviewer identity](../packages/crew/tests/interactive-review-events.test.ts#L812) |
| Take your live brief through agent drafting, editing in Studio, version-specific review and export with your installed Interactive. | Not tried yet | [document service](../packages/crew/src/interactive/bridge-pool.ts#L1338) · [source](../packages/crew/src/interactive/doc-checks-routes.ts#L215) |

## Work with data, apps and issue trackers

| What you can check | Status | Evidence |
|---|---|---|
| A new source starts with no project selected. Selecting a project makes its structure available to that project’s chat. | Tested | [source visibility](../packages/crew/tests/knowledge-gate.test.ts#L124) · [related test](../packages/crew/tests/knowledge-package.test.ts#L241) |
| An agent can see structure while row queries stay off. A separate approval rule still applies. | Tested | [agent queries](../packages/crew/tests/knowledge-gate-first-use.test.ts#L278) · [related test](../packages/crew/tests/knowledge-gate-first-use.test.ts#L288) |
| Draft and check a query before running it. Return up to 50 rows to the person and keep them out of this drafting step. | Tested | [ask and query](../packages/crew/tests/sources-ask.test.ts#L583) |
| Detect a CSV header, infer types and build a read-only snapshot on a supported Node runtime. | Tested | [CSV upload](../packages/crew/tests/sources-uploads.test.ts#L117) · [source](../packages/crew/src/sources/uploads.ts#L172) |
| Read the first worksheet of an XLSX upload. | Tested | [workbook](../packages/crew/tests/sources-uploads.test.ts#L152) |
| Accept a plain database and refuse a database with a trigger or view. | Tested | [SQLite upload](../packages/crew/tests/sources-uploads.test.ts#L167) |
| The checked candidate needs a distinct evaluator. A stand-in judge cannot replace that evaluator. | Tested | [ordinary app turn](../packages/crew/tests/apps-turns.test.ts#L369) · [related test](../packages/crew/tests/apps-turns.test.ts#L407) |
| A one-seat turn is a separate choice with reduced assurance. Only the exact setting `floor` enables that option. | Tested | [one-seat choice](../packages/crew/tests/apps-turns.test.ts#L1842) · [related test](../packages/crew/tests/apps-turns.test.ts#L1870) |
| A finished one-seat turn waits for a person. The preview shows the candidate without changing the current version. | Tested | [pending candidate](../packages/crew/tests/apps-turns.test.ts#L1911) · [related test](../packages/crew/tests/apps-turns.test.ts#L1989) |
| A person must supply the preview’s digest. The result is marked `accepted` and carries no reviewer. | Tested | [acceptance](../packages/crew/tests/apps-turns.test.ts#L1922) · [related test](../packages/crew/tests/apps-turns.test.ts#L2055) |
| Discard a candidate and refuse a later attempt to use its digest on another turn. | Tested | [replacement](../packages/crew/tests/apps-turns.test.ts#L2086) |
| Save the manifest before starting publication and exclude builders since the last publication from its check. | Tested | [publish job](../packages/crew/tests/apps-publish-run.test.ts#L128) |
| In the Postgres fixture, a new action needs a grant and a confirmation card. An agent cannot grant, prepare or run it. | Tested | [write access](../packages/crew/tests/apps-writes.test.ts#L65) · [related test](../packages/crew/tests/apps-writes.test.ts#L179) |
| Read a linked GitLab item through the profile using a recorded tool call. | Tested | [tracker read](../packages/crew/tests/pm-profiles.test.ts#L123) |
| GitLab write tools start disabled. A test profile exercises a comment and transition after confirmation. | Tested | [tracker writes](../packages/crew/tests/pm-gitlab-glab.test.ts#L208) · [related test](../packages/crew/tests/pm-verbs.test.ts#L123) |
| Build and publish a dashboard using your live source, provider credentials and deployment target. | Not tried yet | [publish route](../packages/crew/src/apps/routes.ts#L632) |

## Map a project and reuse decisions

**Memory scope.** The approval tests below exercise the service API.
Studio’s **Add with chat** asks for one project or **Every project** before
filing proposals. Editing the words keeps that choice.
[Check the scope before approval](running-jobs.md#memory-and-rules).

| What you can check | Status | Evidence |
|---|---|---|
| Refresh the projects containing a repository in sequence. | Tested | [graph refresh](../packages/crew/tests/project-graph-auto-refresh.test.ts#L24) |
| Use a graph that contains the job’s repository and report partial coverage when another member is missing. | Tested | [graph choice](../packages/crew/tests/project-graph-binding.test.ts#L107) · [related test](../packages/crew/tests/project-graph-binding.test.ts#L191) |
| Fall back to the repository graph when the project graph has never been built. | Tested | [unbuilt graph](../packages/crew/tests/project-graph-binding.test.ts#L205) |
| A domain model job runs in phases with an explicit scope and refuses a missing scope. | Tested | [scope](../packages/crew/tests/domain-model-k1.test.ts#L543) · [related test](../packages/crew/tests/domain-model-k1.test.ts#L554) |
| Distinguish an unregistered repository from a registered one with no requirements model. | Tested | [requirements](../packages/crew/tests/requirements-not-generated-coverage.test.ts#L50) · [related test](../packages/crew/tests/requirements-not-generated-coverage.test.ts#L66) |
| A person’s ruling updates the model on the next read. A non-human request is refused. | Tested | [rulings](../packages/crew/tests/domain-model-k1.test.ts#L692) · [related test](../packages/crew/tests/domain-model-k1.test.ts#L711) |
| A transient failure or a test runner that could not start does not automatically become a lesson. | Tested | [retry evidence](../packages/crew/tests/run-learnings.test.ts#L340) |
| Use a separate helper to propose lessons from job evidence. If only the builder is available, file nothing from that material. | Tested | [proposal author](../packages/crew/tests/run-learnings.test.ts#L379) · [related test](../packages/crew/tests/run-learnings.test.ts#L427) |
| Limit the end-of-job report to five valid lessons. | Tested | [report limit](../packages/crew/tests/run-learnings.test.ts#L848) · [source](../packages/crew/src/learnings/service.ts#L49) |
| Extracting the evidence alone files no proposal from that raw material. | Tested | [extraction only](../packages/crew/tests/run-learnings.test.ts#L439) |
| Agents cannot accept or reject knowledge proposals. | Tested | [approval](../packages/crew/tests/knowledge-review-route.test.ts#L53) |
| Approve an edited copy of a memory. Choosing project scope for an operator memory files a project copy. | Tested | [edited proposal](../packages/crew/tests/capture-routes.test.ts#L244) · [related test](../packages/crew/tests/capture-routes.test.ts#L409) |
| Filter by repository and project, then put scoped lessons before broader ones. | Tested | [recall scope](../packages/crew/tests/run-learnings.test.ts#L883) · [related test](../packages/crew/tests/run-learnings.test.ts#L890) |
| Add approved lessons to a workflow brief. If the memory store cannot be read, launch without the lessons. | Tested | [recall fallback](../packages/crew/tests/run-learnings.test.ts#L901) |
| With the optional Estate test enabled, a proposed lesson becomes available to a later brief only after approval. | Tested | [Estate integration](../packages/crew/tests/run-learnings.test.ts#L1002) |
| Keep history when updating a schedule and index merged knowledge once per changed tree. | Tested | [schedule](../packages/crew/tests/learn-schedule.test.ts#L80) · [related test](../packages/crew/tests/learn-schedule.test.ts#L204) |

## Share records and control a campaign

| What you can check | Status | Evidence |
|---|---|---|
| Honor an explicit memory path. Without one, separate custom state homes get separate memory stores. | Tested | [memory location](../packages/crew/tests/estate-mcp-client.test.ts#L330) · [related test](../packages/crew/tests/estate-mcp-client.test.ts#L366) |
| Team mode with a store URL selects a team schema. Without both settings governance uses the local sidecar. | Tested | [governance store](../packages/crew/tests/governance-store-team.test.ts#L31) · [related test](../packages/crew/tests/governance-store-team.test.ts#L41) |
| The startup guard refuses a second daemon when another holds the team store, unless explicitly overridden. | Tested | [second service](../packages/crew/tests/team-daemon-guard.test.ts#L9) |
| A simulated migration forwards the dry-run option and scopes ledgers by run. | Tested | [QE migration](../packages/crew/tests/qe-migrate.test.ts#L75) |
| A simulated retry after acknowledgement reuses the same audit record IDs. | Tested | [audit retry](../packages/crew/tests/audit-shipper.test.ts#L114) |
| Approve a memory in one installation and recall it in a second installation using your shared Estate store. | Not tried yet | [shared memory](../packages/crew/src/core/estate-mcp-client.ts#L190) |
| Expand each unpinned scenario across selected repositories. Keep a pinned scenario on its named repository. | Tested | [scenario expansion](../packages/crew/tests/testing-multiscope.test.ts#L469) · [related test](../packages/crew/tests/testing-multiscope.test.ts#L539) |
| Send the plan’s dependency conditions, failure policy and concurrency limit to the launch adapter. | Tested | [campaign launch](../packages/crew/tests/campaign-plan.test.ts#L43) · [related test](../packages/crew/tests/campaign-routes.test.ts#L110) |
| A separate supervisor test stops remaining nodes with a simulated clock. The standard campaign route does not start that supervisor. | Tested | [budget simulation](../packages/crew/tests/campaign-supervision.test.ts#L171) · [source](../packages/crew/src/campaigns/routes.ts#L167) |

## Speak to Studio

| What you can check | Status | Evidence |
|---|---|---|
| Report whether the local transcription engine or model is missing. | Tested | [voice setup](../packages/crew/tests/voice.test.ts#L105) |
| The transcription route accepts WAV and declines JSON using a substitute transcription service. | Tested | [audio input](../packages/crew/tests/voice.test.ts#L303) |
| Use local transcription in Studio. Check the question on screen and use the buttons to make consequential decisions. | Beta | [local voice](../packages/crew/src/voice/routes.ts#L96) · [source](../packages/crew/src/voice/routes.ts#L111) |

[Back to Crew](../README.md)
