---
id: terminal-hitl-gate
title: CLI approval at the current human gate
maps_to: [SC-009]
trust_level: local-dev
tags: [crew, cli, hitl, gate, terminal]
status: active
---

**Example · Not tried yet.** SC-009 has two five-second timing targets.
The historical Design example assumed a fixed sequence of phases. This
check follows the unit that Crew actually paused.

## Goal

Approve a simple pending decision from a terminal and observe the work
continue without using Studio.

## Preconditions

Use a disposable loopback daemon with stub workers and a single operator.
Prevent other clients or automatic rules from answering the question.
Keep the test port as `port` and the returned run ID as `run_id`. If the
service requires sign-in, use the operator's bearer for the CLI and
[authenticated reads](../../docs/running-jobs.md#check-that-you-are-talking-to-the-right-service)
on that same port.

## Steps

1. Start a new [free-text stub run](feature-workflow-end-to-end.md) with
   `humanConfirm: "before:1"` instead of `"none"`. Keep `power: false` and
   `deliver: "none"`. The [bridge test](../../packages/crew/tests/integration/daemon-bridge.test.ts#L127)
   shows the gate before unit 1. For a multi-step case, record the actual
   next unit in the plan as well.
2. Poll `GET /api/v1/runs/:id` once per second for up to 10 seconds for
   `run.session.status` of `awaiting_human`. Read `GET /api/v1/runs/:id/gate`.
   Match `runId`, `ord`, `gateKind` and the prompt. Save `gateSeq` if present.
   Proceed only for this test's ordinary `run_level` question with an
   offered `approve` action to continue. Stop if anything differs.
3. Record `t0` immediately before starting the CLI process. Record `t1`
   when it exits, along with its exit code and output.

   ```sh
   wicked-crew gate --run "$run_id" --port "$port"
   ```

4. Read `GET /api/v1/runs/:id/events`. Record `t2` when a new `resumed`
   event for the paused unit appears. Check for `unitExecuting` and
   `unitDone` for that unit and read the run again. On a multi-step run,
   also check that the next planned work starts.

The command approves the current gate by default. `--phase` and `--action`
do not select a gate. For decisions that must match an exact opening, use
[Studio or the API](../../docs/running-jobs.md#answer-a-gate) with `ord`,
`gateSeq` and any required `planRev`. The CLI sends no such checks.

## Assertions

- A1. The CLI exits with code 0.
- A2. `t1 - t0 < 5000` ms.
- A3. `t2 - t1 < 5000` ms, with the same run and ordinal as the question.
- A4. The released unit runs. A single-unit stub job can already be
  `completed` by the next read. Leave the original next-step assertion
  open until a multi-step job shows the following unit actually running.

## Evidence

Keep `cli-exit.json` with timings, exit code and sanitized output. In
`phase-states.json` keep the gate, run snapshots and matching events.
Compare the actor and approval with `GET /api/v1/audit?runId=:id` when
available. Exclude authorization headers.
