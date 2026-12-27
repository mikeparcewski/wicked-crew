# Run Crew's campaign scenarios

[The plan](campaign-recon.json) describes five scenarios drawn from the
[operator scripts](../README.md). Each scenario file has its own prerequisites,
steps and expected outputs. A plan describes the checks to run. It contains
no result for the version you have installed.

From the Crew repository root, set `GARDEN_ROOT` to a local Garden checkout.
Validate the plan before selecting the scenarios.

```bash
python3 "${GARDEN_ROOT:?Set GARDEN_ROOT}/scripts/qe/campaign_plan.py" \
  validate e2e/campaign/campaign-recon.json
```

## Choose scenarios and isolate their state

| Scenario | What it checks | What it needs |
|---|---|---|
| [API smoke](scenarios/crew-e2e-api-smoke.md) | Health, create a project and read it back | An isolated `CREW_API`. Does not use an agent. |
| [Adapter handshake](scenarios/crew-e2e-acp-handshake.md) | Open an ACP session and send a prompt | Set `ACP_BINARY` to a working adapter. Uses a real prompt. |
| [Project model](scenarios/crew-e2e-project-model.md) | Project state across a restart | An Interactive checkout in `../wicked-interactive` or `WICKED_INTERACTIVE_REPO`. The script starts a separate stack and needs port 4491 to itself. |
| [Insight rail](scenarios/crew-e2e-insight-rail.md) | Inspect a running job in a browser | A dedicated `CREW_API` and `STUDIO_URL`, a signed-in Claude Code helper, Python Playwright and Chromium. |
| [Usage and coverage](scenarios/crew-e2e-burn-cov.md) | Read usage and open the coverage dialog | The same isolated browser setup, with a Claude Code helper that reports usage. |

The API smoke steps and both browser scripts send API requests without a
bearer token. When sign-in is required, even the smoke script's health
request returns `401`, which the script can report as an unreachable daemon.
Use these examples only with a disposable loopback service that accepts
those requests. Keep sign-in enabled on shared services and use the
[signed-in walkthrough](../../docs/running-jobs.md#check-that-you-are-talking-to-the-right-service)
for manual checks there.

Give the test service its own state and accounts. Without its own files it
uses your normal Crew data. Start it from the checkout, for example:

```bash
SCRATCH="$(mktemp -d)"
node packages/crew/dist/cli/index.js serve --port 7941 \
  --db "$SCRATCH/core.db" --bus-db "$SCRATCH/bus.db"
```

In the runner shell set both URLs explicitly. These values assume the test
service serves Studio on port 7941. Confirm the actual port first. Some scripts default to a
developer's normal service.

```bash
export CREW_API="http://127.0.0.1:7941/api/v1"
export STUDIO_URL="http://127.0.0.1:7941"
```

The API smoke scenario creates a project. Give each run a separate temporary
directory and a unique `QE_FIXTURE_NS`. Keep the project restart script
exclusive. The browser cases can change shared state and generate charges.

## Read the results

Run the numbered steps in order and compare the captured output with the
scenario and the plan's `pass_criteria`. Keep the run's environment manifest
and evidence with the results. A successful API check alone says nothing
about the browser or the real adapter.

Only the API smoke scenario is intended for routine pull request checks.
For the remaining scenarios arrange separate time, spending and retry
controls. Crew's campaign API limits concurrency. See
[campaign limits](../../docs/campaign-budgets.md) and
[what Crew tests](../../docs/whats-tested.md).
