# 009. Thread Queue Decision Log

**Status:** draft

This section owns the rows of the thread queue's decision log, `$PASEO_HOME/thread-queue/decisions.jsonl` (section [007](007-thread-queue-files.md)). `agent/thread-queue/index.test.ts` pins the row-level behavior and is the authority where this section and a test differ.

**Sources:** `agent/thread-queue/index.ts` (`row`, `activeSettings`, `refreshOrder`, `requestTurnStart`, `noteAgentState`, `startFor`, `noteDiscard`, `pickIdleToClose`, `noteIdleClosed`, `noteClosedNotice`), `agent/thread-queue/decide.ts` (`decideTurnStart`), `agent/thread-queue/index.test.ts`. Paths are relative to `packages/server/src/server/`.

## Events

Every row is written by `row` in `agent/thread-queue/index.ts`. Every row has `ts`, `event`, `mode` and `rank`. `mode` is `off` when no settings parse; `rank` is `null` when the row has no agent or the agent is unranked. `cap` is present while a settings file parses.

| Event                                        | Extra fields                                      | Written in         |
| -------------------------------------------- | ------------------------------------------------- | ------------------ |
| `wait`, `would-wait`, `admit`, `stall-admit` | `agentId`, `door`                                 | `requestTurnStart` |
| `start`, `direct`, `ungated`                 | `agentId`, `door`, `working`, `waitedMs` optional | `noteAgentState`   |
| `discard`                                    | `agentId`, `messageIds`                           | `noteDiscard`      |
| `would-close`                                | `agentId`                                         | `pickIdleToClose`  |
| `idle-close`                                 | `agentId`                                         | `noteIdleClosed`   |
| `closed-notice`                              | `agentId`                                         | `noteClosedNotice` |
| `settings-change`, `config-error`            | none                                              | `activeSettings`   |
| `order-stale`, `order-fresh`                 | none                                              | `refreshOrder`     |

For when each row is written, read the function and `agent/thread-queue/index.test.ts`.

`waitedMs`, when present, is elapsed time on the clock in the agent's note; it is not proof of a hold. Read `noteAgentState`.

## Rows per Ask

Each ask (`requestTurnStart`) first refreshes settings through `activeSettings`. That refresh may write `settings-change`, `config-error` or an order row and rewrite `state.json`. With no valid settings or mode `off` the ask then returns yes and writes no admission row.

Once the ask reaches `decideTurnStart`, each reason writes the rows below. `working` and `both` behave the same at the ask. The start row that may follow is not part of this grid; read `startFor`.

| Reason                        | `shadow`              | `working` and `both` |
| ----------------------------- | --------------------- | -------------------- |
| `exempt`                      | none                  | none                 |
| `admit`                       | `admit`               | `admit`              |
| `stall-admit`                 | `stall-admit`         | `stall-admit`        |
| `already-admitted`            | none                  | none                 |
| `wait`, agent not in line     | `would-wait`; allowed | `wait`; refused      |
| `wait`, agent already in line | none; allowed         | none; refused        |

## Version History

This section is at 0.3.0.

| Version | Date       | Changes                                                                                             |
| ------- | ---------- | --------------------------------------------------------------------------------------------------- |
| 0.3.0   | 2026-12-17 | Written-when column cut; the table names the writing function                                       |
| 0.2.0   | 2026-12-17 | At-start column cut; start rows follow the held note; ask refresh may write settings and order rows |
| 0.1.0   | 2026-12-17 | Split from 007; rows per ask reason and mode; `start` includes shadow would-wait                    |
