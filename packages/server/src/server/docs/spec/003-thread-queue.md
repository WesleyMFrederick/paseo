# 003. Thread Queue

**Status:** draft

The thread queue limits how many agents work at once (the working cap) and how many idle agents the idle cap lets stay open. It is a fork addition. An outside tool writes its settings and its order file; section [007](007-thread-queue-files.md) owns the files and section [009](009-thread-queue-log.md) the decision log.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `row`, `noteAgentState`), `agent/thread-queue/decide.ts` (`decideTurnStart`, `pickIdleThreadToClose`), wired in `bootstrap.ts` (`createThreadQueue` call, `createIdleRuntimeCleanup` call), `websocket-server.ts` (`createAgentMessageDelivery` call), `agent/agent-messages/delivery.ts` (`mayStartTurn`, `mayStartBatch`, `advance`, `markHeld`), `agent/idle-runtime-cleanup/index.ts` (`collect`, `enforceIdleCap`), `agent/finish-subscriptions/index.ts` (`noteClosedNotice` call). Paths are relative to `packages/server/src/server/`.

## Modes

The `mode` field in `settings.json` picks what the queue enforces. The idle-cap column covers only closes the idle cap drives; ordinary idle cleanup (see Idle Cap) runs in any mode.

| Mode      | Working cap                                                              | Idle-cap closes                                                            |
| --------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `off`     | Every ask is allowed; the queue's memory resets when the settings change | None; no pick is made                                                      |
| `shadow`  | Every ask is allowed; an ask that would wait can log `would-wait`        | Closes nothing; can log `would-close` (see [009](009-thread-queue-log.md)) |
| `working` | Enforced                                                                 | Closes nothing; can log `would-close` (see 009)                            |
| `both`    | Enforced                                                                 | May close one more eligible runtime per cleanup pass                       |

In `shadow`, `status()` returns nothing, so senders see no held notice. With no settings file the queue behaves as `off`.

## Turn Admission

The message line asks the queue (`delivery.ts` `mayStartTurn`) for some agent-created first prompts and some queued messages to a recipient that is not running. Section [008](008-turn-starts.md) names the ask sites and what bypasses the ask. An error thrown by the queue allows the turn to start.

For a turn that asks:

1. **Exempt** — an agent in `exemptAgentIds` is allowed to start at once
2. **Already let in** — an agent recently let in and not yet working can start again without a new slot (`SLOT_HOLD_MS`; read `decideTurnStart`)
3. **Free slot** — free slots are `workingCap` minus working agents minus agents let in but not yet working; an agent whose place in line is within the free count is allowed to start (`admit`)
4. **Stall** — the first in line can start over the cap after a long wait with nobody let in (`STALL_AFTER_MS`, `stall-admit`; read `decideTurnStart` for the clocks)
5. **Wait** — otherwise the turn waits and the message line asks again later. In `shadow` the turn is allowed to start anyway

Line order follows `ranks`, lower first; unranked agents go after every ranked agent; ties go to whoever waited longest. Rules that free a slot:

- An agent at a permission prompt holds no slot
- A let-in agent that does not show as working within 120 seconds gives its slot back (`SLOT_HOLD_MS`)
- A waiter that stops asking can drop out of the line (`WAITER_FORGET_MS`; read `decideTurnStart`)

**Held notice.** A queued message with a source can get a notice in its receipt with its place, the working count and the cap, when the enqueue-time ask refuses the turn (`markHeld`, `describeHeldTurn`). In `shadow` no notice is built, since `status()` returns nothing.

## Idle Cap

Idle runtime cleanup runs while it is on (`idleRuntimeCleanup` in host config, default on). Each pass (`collect`) does two things:

1. **Ordinary cleanup, any mode** — an eligible runtime idle for about an hour is closed, whatever the queue mode (the exact clock is in `agent/idle-runtime-cleanup/index.ts`)
2. **Idle-cap close, `both` only** — the remaining eligible runtimes are the candidates; while there are more than `idleCap`, the queue picks one and the pass tries to close it (`enforceIdleCap`, `pickIdleThreadToClose`). The pick order is unranked first, then the highest rank number, then the one idle longest

The cap counts candidates, not every idle agent. A runtime is not a candidate when it has no session, when any agent in its family (it and its descendants) is not eligible, is protected or is vetoed by its provider, or when `hasPendingForChild` returns true (called in `agent/idle-runtime-cleanup/index.ts`, defined in `agent/finish-subscriptions/index.ts`). Protected means `hasPendingForCaller` returns true (defined in `agent/finish-subscriptions/index.ts`) or it has queued messages not held by a Stop (`isProtected` in `bootstrap.ts`). A close re-checks eligibility first and can be refused.

## Version History

This section is at 0.7.0.

| Version | Date       | Changes                                                                                        |
| ------- | ---------- | ---------------------------------------------------------------------------------------------- |
| 0.7.0   | 2026-12-17 | Queue answers allow a start; idle veto names `hasPendingForChild` and `hasPendingForCaller`    |
| 0.6.0   | 2026-12-17 | Cut when `would-close` and `would-wait` are logged and the fixed let-in window                 |
| 0.5.0   | 2026-12-17 | Audit fixes: would-close needs a new pick; clocks and held-notice conditions point at the code |
| 0.4.0   | 2026-12-17 | Asks at save time as well as dispatch; any message source counts                               |
| 0.3.0   | 2026-12-17 | Start paths rebuilt from call sites and moved to 008                                           |
| 0.2.0   | 2026-12-17 | Narrowed admission, held notice and idle cap to the code; files and log moved to 007           |
| 0.1.0   | 2026-12-17 | First contract                                                                                 |
