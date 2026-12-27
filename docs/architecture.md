# How Crew runs a job

A team asks for a correction to an order total and an explanation for customers.
The code change and the customer page can use the same project, but each has its
own history. Follow the job ID for the fix and the document ID and version for
the page.

## From request to result

| Boundary | What happens | What to inspect |
|---|---|---|
| Studio or another client | The browser loads the [bundled Studio files](../packages/crew/src/api/server.ts#L3600). Clients call the Crew service under `/api/v1` and follow live events on `/ws`. | [Check the service and caller](running-jobs.md#check-that-you-are-talking-to-the-right-service). A working page establishes only that the interface loaded. |
| Crew, the job engine | Crew reads the request, project and helper availability. It selects relevant context and hands the job to its [embedded Core binding](../packages/crew/src/core/adapter.ts#L2857). | Read the actual brief and plan, including any accepted changes to the review requirements. |
| Core and the workers | The runtime assigns steps, records attempts and can stop for a decision. Governed work normally runs in pods on the service machine’s local cluster. Helpers use their own provider sign-ins. | Check [seat eligibility](seats.md), who did the work and who evaluated it. A fallback or skipped check changes what the result establishes. |
| Checks and delivery | The workflow determines which checks and approvals apply. A person may have to answer a [pending gate](../packages/crew/src/api/routes.ts#L10391). | Inspect [the result and delivery record](running-jobs.md#read-the-result) before relying on a branch or pull request. Merging follows the code host’s rules. |
| Interactive, the editorial engine | Studio edits a document through Crew’s [project bridge](../packages/crew/src/interactive/bridge-pool.ts). Interactive saves versions and handles restoration and export. Crew can run drafting and review jobs against that work. | Compare the displayed version, the [review version](running-jobs.md#review-a-presentation-before-exporting) and the version being exported. An older verdict can remain visible. |

Garden supplies the workers’ skills and tools. Estate supplies code maps,
knowledge and memory. Inspect the [approved context](running-jobs.md#memory-and-rules)
that actually entered a brief. A memory’s project or repository scope alone
cannot tell you whether a job used it.

## Where a demo runs

A **Demo video** job records the app on the machine running Crew. Garden
uses the job’s browser dependencies. Interactive opens the saved takes in
Studio for editing and export. Those steps can use different browser
installations.

If recording works but editing reports a missing browser, check the
[editor bridge environment](../packages/crew/src/interactive/bridge-pool.ts#L480).
Crew sets `PLAYWRIGHT_BROWSERS_PATH` for the bridge to
`interactive/recorder-browsers` under the
[Crew state directory](../packages/crew/src/interactive/bridge-root.ts#L83).
Run `wicked-interactive doctor --json` with that path and the bridge’s
settings. A successful check in your usual shell can describe another
browser cache.

## What survives a restart

The default [database path](../packages/crew/src/cli/index.ts#L156) is
`~/.wicked-crew/core.db` for the service user. Crew [opens Core](../packages/crew/src/core/adapter.ts#L1758)
on that path. Its [state home](../packages/crew/src/projects/state-home.ts#L139)
is the enclosing directory. A second filename in the same directory may still
share adjacent state. Use separate directories for independent installations.

| Choice | Effect on later work |
|---|---|
| Restart the same service with the same files | Read the saved run, attempts and pending decision before deciding how to continue. A process interrupted during a step may still need recovery. |
| Use `--db :memory:` | The job store is temporary. Other files, agent profiles, repositories and external effects can persist. Use a file for work you need to recover. |
| Set `WICKED_RUNTIME=team` | Require authenticated callers. Crew [rejects a database URL for `--db`](../packages/crew/src/cli/index.ts#L638). Team governance, audit copies, memory and code graphs have [separate settings](auth.md#which-records-the-team-shares). |
| Move work to another Crew service | Use an eligible [open pull request](running-jobs.md#continue-a-pull-request-on-another-machine) or hand off the deliverable and context. The receiving service starts a new job. Sharing memory does not move a running worker or its pending approvals. |

Treat the state directory, checkouts, generated artifacts, helper profiles
and any separately configured stores as parts of the installation. A copy of
`core.db` alone is incomplete. Protect backups like the service itself.

## Connect people to the same work

1. Choose one service machine. Start it with [named accounts](../README.md#start-with-a-named-account).
   Leave the cluster, helper setup, repository access and code host login there.
2. Give each teammate their own identity. Use [HTTPS or an SSH tunnel](auth.md#give-a-teammate-access)
   from another machine. A proxy must also carry the WebSocket upgrades.
3. Check `GET /api/v1/whoami` from the client, followed by health and the roster.
   Use [the read-only requests](running-jobs.md#check-that-you-are-talking-to-the-right-service)
   before launching a job. Sign the chosen helpers in separately.
4. After a disconnect, inspect the job again. Answer the current decision
   explicitly. [Resuming](../packages/crew/src/api/routes.ts#L9711) can approve
   a waiting gate. The CLI commands `start` and `resume` each boot a service.

Before an upgrade, [drain and restart](../README.md#upgrade-or-troubleshoot)
the existing service. Compare the running version with the one your shell
finds. Check the [installed companion versions](../README.md#using-interactive)
and the original state path before diagnosing missing work.

[Run a job](running-jobs.md) · [Data sources](data-sources.md) · [Tests and limits](whats-tested.md)
