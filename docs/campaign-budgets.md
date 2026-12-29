# Plan campaign size, concurrency and cost

A campaign runs several jobs as a set. **The campaign API limits concurrent
work. It does not apply a campaign-wide spending cap, elapsed-time budget or
25-job ceiling.** If you have a hard limit, keep the batch small and arrange
separate controls before launching unattended work.

## Estimate the work before you start

For example, to ask about the same change in a billing service and its
dashboard, send this body to `POST /api/v1/campaigns`. Substitute two
registered repository IDs. It creates work and can use paid model calls.

```json
{
  "name": "Where do monthly totals come from?",
  "repoRefs": ["billing", "dashboard"],
  "maxConcurrency": 1,
  "policy": "continue_independent",
  "scenarios": [
    {
      "id": "trace",
      "agent": {
        "workflow": "analyze",
        "problem": "Trace the monthly refund total to its source and cite the code."
      }
    }
  ]
}
```

One scenario without its own `repoRef` expands across the two selected
repositories, yielding two jobs. A scenario with its own `repoRef` stays
pinned. Counting the entries in `scenarios` alone can underestimate the
work. Allow for retries and the agents involved in reviews.

| Launch field | What it controls |
|---|---|
| `maxConcurrency` | Integer from 1 to 64. The default is 2. Lower values let fewer jobs run at once. |
| `policy` | How to handle failure. Choose `fail_fast`, `continue_independent` (default) or `human_gate_on_failure`. |
| `deps` and `depsCondition` on a scenario | Which other scenarios must finish first. The default is `on_success`. Use `on_terminal` to allow a dependency to finish unsuccessfully. |
| `denialGate` | Select `hold` or `auto_reject` for escalation. An automatic rejection doesn't approve work or set a budget. |

Each scenario needs a unique ID and exactly one of `agent` or `tool`.
In authenticated mode only a person with sufficient access can supply a
tool command. See [who may start work](auth.md#non-human-actors).

## Watch and stop work

Save the returned `campaignId`. A launch scoped with `repoRefs` or
`projectId` also returns initial `runIds`. Use `GET /api/v1/campaigns/:id`
to check progress and follow each job's decisions and delivery. Look at
per-job usage alongside the provider account's own figures. Model cost
estimates can differ from charges under a subscription.

- `POST /api/v1/campaigns/:id/cancel` requests cancellation. Check the
  campaign and its jobs afterward. Work already performed can still incur
  charges.
- `POST /api/v1/campaigns/:id/resume` requests resumption. Review what
  remains before continuing.

The [campaign routes](../packages/crew/src/campaigns/routes.ts#L110)
resolve scope, build the [execution plan](../packages/crew/src/campaigns/plan.ts#L421)
and send it to the engine. [Route tests](../packages/crew/tests/campaign-routes.test.ts#L110)
exercise that handoff with a substitute launch function.

## What the supervision tests cover

The separate [supervision module](../packages/crew/src/campaign/supervision.ts#L113)
can resolve and simulate a budget policy. The standard daemon launch path
doesn't start that supervisor. The values below describe the module's own
defaults. Setting these variables alone does not give a campaign launched
through Studio or the API a spending limit.

| Variable | Supervision module default |
|---|---|
| `WICKED_CAMPAIGN_BUDGET_SECS` | 14,400 seconds elapsed, including time waiting for people |
| `WICKED_CAMPAIGN_NODE_TIMEOUT_SECS` | 1,800 seconds of running time for a job |
| `WICKED_CAMPAIGN_MAX_NODES` | 25 jobs for the module's explicit count check |
| `WICKED_CAMPAIGN_MAX_COST_USD` | Unset. The module needs reported job costs to apply a ceiling. |
| `WICKED_CAMPAIGN_KILL_POLICY` | `kill-running`. The alternative is `abandon-running`. |
| `WICKED_UNIT_TIMEOUT_SECS` | The module selects 900 seconds unless supplied. The engine also has an independent per-unit timeout setting. |

[The budget tests](../packages/crew/tests/campaign-supervision.test.ts#L171)
drive the module with a simulated clock and scheduler. They do not demonstrate
a live campaign stopping at a dollar or time limit. A per-unit timeout cannot
limit the total duration of a campaign.

[Back to Crew](../README.md) · [What’s tested](whats-tested.md)
