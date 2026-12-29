---
id: studio-connectivity
title: Studio WebSocket connection and recovery after disconnection
maps_to: [SC-S01, SC-S05]
trust_level: local-dev
tags: [studio, websocket, connectivity, error-state, react]
status: active
---

**Example · Not tried yet.** SC-S01 and SC-S05 check the live connection
and the disconnected view. The `connection-status` element is the
lost-connection alert. It disappears when Studio connects.

## Preconditions

Use an isolated Studio test harness with its own Crew service or controlled
API and WebSocket fixtures. Finish test sign-in first. A token prompt
suppresses the connection alert. Attach console, page-error and WebSocket
listeners before mounting Studio.

## SC-S01 — Connect

1. Record `t0` as the app mounts. Observe the active `/ws` socket.
2. Record `t1` when it opens. Check that it stays open, the app is usable
   and the lost-connection alert is absent. The alert can also be absent
   while connecting, so verify the socket itself.

## SC-S05 — Disconnect

3. In the harness, close the active socket and keep replacement sockets
   unavailable. Leave the mounted page visible. To model a stopped daemon,
   also make `/api/v1/health` unavailable to this page.
4. Inspect `[data-testid="connection-status"]`. Expect an alert labelled
   `disconnected` that explains the lost connection and how to recover.
   If only the socket is unavailable and health still answers, expect the
   message about paused live updates after the next health check.
5. Check that the page remains usable and reports the interruption.
   Restore the fixture and observe a new open socket and the alert clearing.

## Assertions and evidence

- A1 (SC-S01). Compare `t1 - t0` with the five-second target. Record both
  observations in `connect-timing.json`.
- A2 (SC-S01). The active socket reaches `WebSocket.OPEN`.
- A3 (SC-S05). Save the visible disconnected alert in `disconnected-ui.png`.
- A4 (SC-S05). Inspect `console-error-log.json` and page errors for
  uncaught exceptions or React error boundaries. Distinguish expected
  failed connection attempts from application crashes.
- A5 (SC-S05). The page stays visible, shows reconnection guidance and
  clears the alert on reconnect. An empty job list is unnecessary when
  the app has saved work.
