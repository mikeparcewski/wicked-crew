---
id: feature-workflow-end-to-end
title: Autonomous free-text run with stub workers
maps_to: [SC-001]
trust_level: local-dev
tags: [crew, run, autonomous, e2e]
status: active
---

**Example · Not tried yet.** SC-001 keeps its original file name for
traceability. The historical request supplied a problem without a workflow.
It exercises the free-text path. A test of the Feature preset needs an
explicit `workflow: "feature"` and separate evidence from its resolved plan.

## Goal

Observe one autonomous stub run from creation through completed work.
Check the recorded decisions as well as the final state.

## Preconditions

Use an isolated, disposable loopback harness with its own state, a fresh
SQLite file and a human operator. Start the stub adapter and HTTP server
as in the [daemon bridge fixture](../../packages/crew/tests/integration/daemon-bridge.test.ts#L69).
Confirm stub mode before sending the synthetic roster. Keep the fixture
away from regular accounts and shared services.

## Steps

1. Build this object and send `JSON.stringify(request)` to
   `POST /api/v1/runs` with `Content-Type: application/json`. The inner
   `clisJson` value is a string. Use a fresh `sessionId` on each run.

   ```js
   const request = {
     problem: "Summarize this synthetic acceptance probe.",
     sessionId: "at-e2e-01",
     power: false,
     deliver: "none",
     humanConfirm: "none",
     clisJson: JSON.stringify([
       { key: "alpha", display_name: "Alpha", binary: "alpha", headless_invocation: "alpha {PROMPT}" },
       { key: "beta", display_name: "Beta", binary: "beta", headless_invocation: "beta {PROMPT}" }
     ])
   }
   ```

2. Save the HTTP status and returned `runId`. Substitute it for `:id` below.
3. Poll `GET /api/v1/runs/:id` every 200 ms for up to 30 seconds. Record
   `run.session.status` and `run.units`. Stop on completion, failure,
   cancellation or an unexpected human gate. Leave any such gate unanswered.
4. Read `GET /api/v1/runs/:id/events` and match the `events` to the units
   by `ord`. Keep the observations even if the target was missed.

## Assertions

- A1. The create response is `201` with the requested run ID.
- A2. The run reaches a terminal state within 30 seconds.
- A3. That state is `completed` with at least one unit and no human intervention.
- A4. Every unit is `done` with `denial_reason: null`. Check for a matching
  `gateDecided` with `allow: true` and a `unitDone` event for each unit.
  Missing decisions leave the gate assertion unverified.

## Check the original Feature goal separately

For a Feature claim, repeat the check with a fresh ID and
`workflow: "feature"`. Use the fixture's registered `repoRef` and
eligible workers for that plan. Preview the job and record the actual
steps, assignments and review requirements. A plan or workflow can
still require a human decision with `humanConfirm: "none"`. A pause
leaves the autonomous Feature claim open. Keep the free-text result
separate even when both runs complete.

## Evidence

Keep `post-response.json`, `run-response.json`, the matching events and
elapsed time in a new directory. The older `vitest-run.txt` summary
(5 files, 27 tests, 7.77 s) describes a previous suite run. Record the
actual scope and result of any separate suite run with its own build.
