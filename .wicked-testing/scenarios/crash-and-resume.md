---
id: crash-and-resume
title: Recover the same pending gate after a daemon crash
maps_to: [SC-002]
trust_level: local-dev
tags: [crew, session, crash, resume, xstate, sqlite]
status: active
---

**Example · Not tried yet.** SC-002 checks recovery while a job waits
for a person. The 15-second target applies after the approval request.
Recovery during an active worker invocation needs a separate check.

## Preconditions

Use a disposable local test environment. Launch a dedicated Crew subprocess
in stub mode on loopback with its own port, home and fresh file-backed
`--db`. Preserve the whole state directory, including the run history.
Keep the test harness's process handle. Never interrupt a shared service.

Prepare a multi-step fixture with completed work, a human gate and a
following unit. Use `power: false` and `deliver: "none"`. The historical
example used the Feature workflow between Clarify and Design. Select
`workflow: "feature"` explicitly for that variant. Inspect the resolved
plan and satisfy any earlier decisions within the fixture first.
A free-text request can produce just one unit and cannot prove recovery
of earlier work.

## Steps

1. Keep the `runId` returned by `POST /api/v1/runs` and substitute it for
   `:id`. Use the test operator's credentials if sign-in is required.
   Poll `GET /api/v1/runs/:id` once per second for `run.session.status`
   of `awaiting_human`. Stop if the fixture never reaches the intended gate.
2. Read `GET /api/v1/runs/:id/gate` and `GET /api/v1/runs/:id/events`.
   Record the question, offered actions, `runId`, `ord`, `gateSeq` and any
   `planRev`. Confirm an ordinary approval will continue the expected
   work. Save the run, gate and event history as `before.json`.
3. Send SIGKILL only to that test subprocess using its retained process
   handle. Wait for exit. Start the same build with the same stub settings,
   home, port and DB path. Wait for readiness and verify the service identity.
4. Read the same run, gate and events again. Save `reopened.json` **before**
   answering. Compare the completed units and confirm the same question,
   ordinal, opening sequence and any revision. Stop if the gate is missing,
   changed or unreadable. Do not launch another job or call `/resume`,
   which can itself approve a waiting gate.
5. For the matching offered `approve` action, send
   `POST /api/v1/runs/:id/gate` with `approve: true` and the current numeric
   `ord` and `gateSeq`. Include `planRev` for a versioned plan. On
   `409 gate_changed` stop and inspect the new question. See
   [answering a gate](../../docs/running-jobs.md#answer-a-gate).
6. From the submission time, allow up to 15 seconds to see a successful
   response and a matching `resumed` event. Follow the released unit
   and the next planned work through the run and event reads. Save
   `after.json` and the differences in `field-diff.json`.

## Assertions

- A1. For every previously completed unit, `id`, `ord`, `phase_ref` and
  `status` in `run.units` agree across all three snapshots.
- A2. The original gate survives the restart. The approval resumes that
  run and ordinal within the target.
- A3. `unitExecuting` or `unitDone` shows the next planned work actually
  started. A later unit may already be done by the first read.
- A4. The history retains earlier completions exactly once. Check for
  repeated execution of an earlier unit, even if its final status agrees.

Keep all four evidence files together. Missing history, missing earlier
work or an unreadable gate leaves the recovery claim unverified.
