# 009. Thread Queue Decision Log

**Status:** draft

This section owns the rows of the thread queue's decision log, `$PASEO_HOME/thread-queue/decisions.jsonl` (section [007](007-thread-queue-files.md)). `agent/thread-queue/index.test.ts` pins the row-level behavior and is the authority where this section and a test differ.

**Sources:** `agent/thread-queue/index.ts` (`row`, `activeSettings`, `refreshOrder`, `requestTurnStart`, `noteAgentState`, `startFor`, `pickIdleToClose`), `agent/thread-queue/decide.ts` (`decideTurnStart`), `agent/thread-queue/index.test.ts`. Paths are relative to `packages/server/src/server/`.

## Events

Every row is written by `row` in `agent/thread-queue/index.ts`. Every row has `ts`, `event`, `mode` and `rank`. `mode` is `off` when no settings parse; `rank` is `null` when the row has no agent or the agent is unranked. `cap` is present while a settings file parses.

| Event                          | Extra fields                                                                | Written when                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `wait` / `would-wait`          | `agentId`, `door`                                                           | An ask finds the agent not in line and decides it waits (`would-wait` in `shadow`); see Rows per Ask                        |
| `admit` / `stall-admit`        | `agentId`, `door`                                                           | An ask lets the agent in; see Rows per Ask                                                                                  |
| `start` / `direct` / `ungated` | `agentId`, `door`, `working`, `waitedMs` when the note carries a wait clock | An agent enters the working set while the mode is not `off`; the event and door come from the note held for it (`startFor`) |
| `discard`                      | `agentId`, `messageIds`                                                     | Queued messages are removed because they can never be delivered; other removals write no row                                |
| `would-close`                  | `agentId`                                                                   | While idle cleanup is enabled, a pass in `shadow` or `working` picks an agent different from the previous pass's pick       |
| `idle-close`                   | `agentId`                                                                   | An idle-cap close succeeded                                                                                                 |
| `closed-notice`                | `agentId`                                                                   | A "was closed" finish notice is handed to the message line for the subscribing agent; `agentId` is the closed agent         |
| `settings-change`              | none                                                                        | The mode changes, including to or from `off`; not at startup                                                                |
| `config-error`                 | none                                                                        | A changed settings file fails to parse; also at startup                                                                     |
| `order-stale` / `order-fresh`  | none                                                                        | The order file's staleness flips; see `refreshOrder` for when                                                               |

`waitedMs` is how long the agent was held; the ask sets the clock.

## Rows per Ask

Each ask (`requestTurnStart`) first refreshes settings through `activeSettings`. That refresh may write `settings-change`, `config-error` or an order row and rewrite `state.json`. With no valid settings or mode `off` the ask then returns yes and writes no admission row.

Once the ask reaches `decideTurnStart`, each reason writes the rows below. `working` and `both` behave the same at the ask. The start row that may follow is not part of this grid: its event and door come from the note still held for that agent when it starts (see `startFor`).

| Reason                        | `shadow`              | `working` and `both` |
| ----------------------------- | --------------------- | -------------------- |
| `exempt`                      | none                  | none                 |
| `admit`                       | `admit`               | `admit`              |
| `stall-admit`                 | `stall-admit`         | `stall-admit`        |
| `already-admitted`            | none                  | none                 |
| `wait`, agent not in line     | `would-wait`; allowed | `wait`; refused      |
| `wait`, agent already in line | none; allowed         | none; refused        |

## Version History

This section is at 0.2.0.

| Version | Date       | Changes                                                                                             |
| ------- | ---------- | --------------------------------------------------------------------------------------------------- |
| 0.2.0   | 2026-12-17 | At-start column cut; start rows follow the held note; ask refresh may write settings and order rows |
| 0.1.0   | 2026-12-17 | Split from 007; rows per ask reason and mode; `start` includes shadow would-wait                    |
