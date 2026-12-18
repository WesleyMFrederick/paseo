# 003. Thread Queue

**Status:** draft

The thread queue limits how many agents work at once (the working cap) and how many idle agents stay open (the idle cap). It is a fork addition. An outside tool writes its settings and its order file; the daemon only reads them.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`), `agent/thread-queue/decide.ts` (`decideTurnStart`, `pickIdleThreadToClose`), wired in `bootstrap.ts` (`createThreadQueue` call), `websocket-server.ts` (`requestTurnStart`), `agent/agent-messages/delivery.ts` (`mayStartTurn`), `agent/idle-runtime-cleanup/index.ts` (`enforceIdleCap`). Paths are relative to `packages/server/src/server/`.

## Files

All files live in `$PASEO_HOME/thread-queue/`. The daemon reads the settings file on each call, so a change takes effect without a restart.

| File              | Writer       | Reader        | Shape                                                                                       |
| ----------------- | ------------ | ------------- | ------------------------------------------------------------------------------------------- |
| `settings.json`   | outside tool | daemon        | `version: 1`, `mode`, `workingCap` (positive integer), `idleCap` (integer, zero or more)    |
| `order.json`      | outside tool | daemon        | `version: 1`, `writtenAt`, `exemptAgentIds`, `ranks` (agent id to number; lower goes first) |
| `state.json`      | daemon       | outside tools | working, held, waiting with place, idle cap and next close, `orderStale`                    |
| `decisions.jsonl` | daemon       | outside tools | one row per event; see Decision Log                                                         |

- **No settings file** — the queue is off and the daemon writes no file and makes no folder (`createThreadQueue` header comment)
- **Bad settings file** — treated as no settings; the daemon logs a `config-error` row
- **Stale order** — an order file older than 5 minutes (`ORDER_STALE_MS`) still applies; the daemon logs `order-stale` once
- **File errors** — logged as `Thread queue file operation failed` and never block a turn

## Modes

The `mode` field picks what the queue enforces.

| Mode      | Working cap                                                 | Idle cap                                         |
| --------- | ----------------------------------------------------------- | ------------------------------------------------ |
| `off`     | Every turn starts; memory resets                            | No close                                         |
| `shadow`  | Every turn starts; a turn that would wait logs `would-wait` | Logs `would-close`; closes nothing               |
| `working` | Enforced                                                    | Logs `would-close`; closes nothing               |
| `both`    | Enforced                                                    | Enforced: closes one idle agent per cleanup pass |

In `shadow`, `status()` returns nothing, so senders see no held notice.

## Turn Admission

Two kinds of turn ask first: a queued message and an agent's first prompt sent through the message line (`delivery.ts` `mayStartTurn`). Other starts, such as a USER prompt, start without asking and are counted when they begin (`noteUnaskedStart`, `noteAgentState`).

1. **Exempt** — an agent in `exemptAgentIds` starts at once
2. **Free slot** — free slots are `workingCap` minus working agents minus agents let in but not yet working; an agent waiting at a place within the free count starts (`admit`)
3. **Stall** — the first in line starts over the cap after it waited 10 minutes and nobody was let in for 10 minutes (`STALL_AFTER_MS`, `stall-admit`)
4. **Wait** — otherwise the turn waits; the message line asks again later

Line order follows `ranks`; unranked agents go after every ranked agent. Rules that free a slot:

- An agent at a permission prompt holds no slot
- A let-in agent that does not show as working within 120 seconds gives its slot back (`SLOT_HOLD_MS`)
- A waiter that stopped asking for 10 seconds while others asked leaves the line (`WAITER_FORGET_MS`)
- A thrown error lets the turn start (`mayStartTurn` catch)

A held message's receipt carries a notice with its place, the working count and the cap (`describeHeldTurn`).

## Idle Cap

Each idle cleanup pass asks the queue to pick one idle agent to close while more than `idleCap` are idle (`pickIdleThreadToClose`). The pick order is unranked first, then the highest rank number, then the one idle longest. An agent with a pending finish notice for its parent is not a candidate (`hasPendingForChild`). The pass runs only when idle runtime cleanup is on (`idleRuntimeCleanup` in host config, default on).

## Decision Log

Each row in `decisions.jsonl` has `ts`, `event`, `mode`, `cap`, `agentId` and `rank`.

| Event                              | When                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `wait` / `would-wait`              | A turn first waits (or would, in `shadow`)                              |
| `admit` / `stall-admit`            | A waiting or asking turn is let in                                      |
| `start` / `direct` / `ungated`     | An agent enters the working set, with door, working count and wait time |
| `discard`                          | Queued messages are dropped                                             |
| `would-close` / `idle-close`       | An idle pick is logged or closed                                        |
| `closed-notice`                    | A parent is told its child was closed                                   |
| `settings-change` / `config-error` | Mode changes, or settings fail to parse                                 |
| `order-stale` / `order-fresh`      | The order file goes stale or fresh                                      |

## Version History

This section is at 0.1.0.

| Version | Date       | Changes        |
| ------- | ---------- | -------------- |
| 0.1.0   | 2026-12-17 | First contract |
