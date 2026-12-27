---
id: studio-hitl-flow
title: Studio gate notification and approval with Undo
maps_to: [SC-S02, SC-S03]
trust_level: local-dev
tags: [studio, hitl, gate, websocket, react]
status: active
---

**Example · Not tried yet.** SC-S02 and SC-S03 measure a live notification
and the operator's answer. Keep the notification, the click and the
decision sent to Crew as separate observations.

## Preconditions

Use a disposable loopback Crew service with stub workers and its matching
Studio bundle. Open the actual service origin in a fresh browser context
at 1280 × 800. Sign in as the test operator if required. Use one clock
for all elapsed times and capture only the synthetic job.

## SC-S02 — Receive a question

1. Open **Jobs** (`/jobs`) with no project filter, viewed job or other
   waiting question. Wait for Studio's `/ws` connection to open. Home
   omits the notification strip and a job already on screen can show the
   question in its own thread.
2. From the fixture, start a new [stub run](feature-workflow-end-to-end.md)
   with `humanConfirm: "before:1"`, `power: false` and `deliver: "none"`.
   Save its `runId`. Capture incoming frames from before launch so that
   an early frame can be matched once the response arrives.
3. Record `t0` when the browser receives `type: "awaitingHuman"` with
   `session` equal to the run ID. Record `t1` when the visible
   `[data-testid="gate-notification"]` card has the matching `data-run-id`.
   Read the question. A previously open gate restored on page load tests
   a different path.

## SC-S03 — Answer the question

4. Select **Open** (`[data-testid="gate-toast"]`) on that card. Check the
   job, question and offered actions against `GET /api/v1/runs/:id/gate`.
   Continue only for the intended `run_level` gate offering `approve`
   with the intent to continue.
5. Record `t2` at the approval click. Keep the tab open and observe the
   **Undo** countdown. Let it expire without another click. The default
   window is 10 seconds. A queued decision is still reversible.
6. Record `tSend` when Studio sends `POST /api/v1/runs/:id/gate`. Check
   `approve: true`, the matching `ord` and `gateSeq` when provided. Confirm
   a successful response. On a changed question stop and inspect it.
7. Record `t3` when work on the released unit starts (`unitExecuting`).
   Confirm the same run and ordinal in `GET /api/v1/runs/:id/events` and
   the resulting state in `GET /api/v1/runs/:id`. Check the job on screen.

## Assertions and evidence

- A1 (SC-S02). Measure `t1 - t0` against the two-second notification
  target. Save `gate-notification-timing.json`.
- A2 (SC-S03). Save `t2`, `tSend`, `t3` and the response status in
  `approval-timing.json`. Report both `t3 - t2` and `t3 - tSend`.
  The historical target of under three seconds **from the click** conflicts
  with the default Undo window. A fast response after sending cannot
  satisfy that target.
- A3. Save the job and matching events in `phase-after-approval.json`.
  Verify the unit ran. A single-unit stub can already have completed.
  The original next-step assertion needs a separate multi-step run with
  evidence that the next planned unit started.
- A4. Check for horizontal overflow on both screens. Keep a 1280 × 800
  screenshot of the notification and the resulting job view.

Retain a missed target or unavailable measurement in the record. An
injected event or a successful POST alone cannot demonstrate this flow.
