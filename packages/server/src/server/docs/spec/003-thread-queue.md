# 003. Thread Queue

**Status:** draft

The thread queue limits how many agents work at once (the working cap) and how many idle agents the idle cap lets stay open. It is a fork addition. An outside tool writes its settings and its order file; section [007](007-thread-queue-files.md) owns the files and section [009](009-thread-queue-log.md) the decision log.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `row`, `noteAgentState`), `agent/thread-queue/decide.ts` (`decideTurnStart`, `pickIdleThreadToClose`), wired in `bootstrap.ts` (`createThreadQueue` call, `createIdleRuntimeCleanup` call), `websocket-server.ts` (`createAgentMessageDelivery` call), `agent/agent-messages/delivery.ts` (`mayStartTurn`, `mayStartBatch`, `advance`, `markHeld`), `agent/idle-runtime-cleanup/index.ts` (`collect`, `enforceIdleCap`), `agent/finish-subscriptions/index.ts` (`noteClosedNotice` call). Paths are relative to `packages/server/src/server/`.

## Modes

The `mode` field in `settings.json` picks what the queue enforces. The idle-cap column covers only closes the idle cap drives; ordinary idle cleanup (see Idle Cap) runs in every mode.

| Mode      | Working cap                                                        | Idle-cap closes                                          |
| --------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| `off`     | Every asking turn starts; the queue's memory resets                | None; no pick is made                                    |
| `shadow`  | Every asking turn starts; a turn that would wait logs `would-wait` | Logs `would-close` when the pick changes; closes nothing |
| `working` | Enforced                                                           | Logs `would-close` when the pick changes; closes nothing |
| `both`    | Enforced                                                           | May close one more eligible runtime per cleanup pass     |

In `shadow`, `status()` returns nothing, so senders see no held notice. With no settings file the queue behaves as `off`.

## Turn Admission

The message line asks the queue (`delivery.ts` `mayStartTurn`) for an agent-created plain-text first prompt and for a queued batch whose messages all have a source, to an idle recipient. It asks when such a message is saved as well as at dispatch, so a slot can be reserved before the turn starts. Section [008](008-turn-starts.md) lists every ask site and every start that does not ask. An error thrown by the queue lets the turn start.

For a turn that asks:

1. **Exempt** — an agent in `exemptAgentIds` starts at once
2. **Already let in** — an agent let in within the last 120 seconds and not yet working starts again without a new slot
3. **Free slot** — free slots are `workingCap` minus working agents minus agents let in but not yet working; an agent whose place in line is within the free count starts (`admit`)
4. **Stall** — the first in line starts over the cap once it has waited 10 minutes and nobody was let in for 10 minutes (`STALL_AFTER_MS`, `stall-admit`)
5. **Wait** — otherwise the turn waits and the message line asks again later. In `shadow` the turn starts anyway

Line order follows `ranks`, lower first; unranked agents go after every ranked agent; ties go to whoever waited longest. Rules that free a slot:

- An agent at a permission prompt holds no slot
- A let-in agent that does not show as working within 120 seconds gives its slot back (`SLOT_HOLD_MS`)
- A waiter whose last ask is more than 10 seconds older than another asker's leaves the line when that agent asks (`WAITER_FORGET_MS`)

**Held notice.** A queued message with a source (an agent message, a finish notice or a pull-request update) gets a notice in its receipt, with its place, the working count and the cap (`markHeld`, `describeHeldTurn`), only when the recipient is not running, the queue refused the turn at enqueue, and the recipient has a place in line. Messages with no source, messages for a running recipient, and messages held for any other reason get no such notice; nor does any message in `shadow`.

## Idle Cap

Idle runtime cleanup runs only when it is on (`idleRuntimeCleanup` in host config, default on). Each pass (`collect`) does two things:

1. **Ordinary cleanup, every mode** — any eligible runtime idle for an hour is closed, whatever the queue mode
2. **Idle-cap close, `both` only** — the remaining eligible runtimes are the candidates; while there are more than `idleCap`, the queue picks one and the pass tries to close it (`enforceIdleCap`, `pickIdleThreadToClose`). The pick order is unranked first, then the highest rank number, then the one idle longest

The cap counts candidates, not every idle agent. A runtime is not a candidate when it has no session, when any agent in its family (it and its children) is not eligible, is protected or is vetoed by its provider, or when it has a pending finish notice for its parent (`hasPendingForChild`). Protected means it has a pending finish notice to receive or queued messages (`isProtected` in `bootstrap.ts`). A close re-checks eligibility first and can be refused.

## Version History

This section is at 0.4.0.

| Version | Date       | Changes                                                                              |
| ------- | ---------- | ------------------------------------------------------------------------------------ |
| 0.4.0   | 2026-12-17 | Asks at save time as well as dispatch; any message source counts                     |
| 0.3.0   | 2026-12-17 | Start paths rebuilt from call sites and moved to 008                                 |
| 0.2.0   | 2026-12-17 | Narrowed admission, held notice and idle cap to the code; files and log moved to 007 |
| 0.1.0   | 2026-12-17 | First contract                                                                       |
