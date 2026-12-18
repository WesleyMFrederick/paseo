# 009. Thread Queue Decision Log

**Status:** draft

This section owns the rows of the thread queue's decision log, `$PASEO_HOME/thread-queue/decisions.jsonl` (section [007](007-thread-queue-files.md)). The daemon appends one row per event.

**Sources:** `agent/thread-queue/index.ts` (`row`, `requestTurnStart`, `noteAgentState`, `startFor`), `agent/thread-queue/decide.ts` (`decideTurnStart`), `agent/thread-queue/index.test.ts`. Paths are relative to `packages/server/src/server/`.

## Events

Every row is written by `row` in `agent/thread-queue/index.ts`; the table covers all of its callers. Every row has `ts`, `event`, `mode` and `rank`. `mode` is `off` when no settings parse; `rank` is `null` when the row has no agent or the agent is unranked. `cap` is present while a settings file parses, so `config-error` rows and a `settings-change` to no settings lack it.

| Event                         | Extra fields                                                           | Written when                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wait` / `would-wait`         | `agentId`, `door`                                                      | A turn first waits (`would-wait` in `shadow`); not `off`                                                                                                                                                                                                |
| `admit` / `stall-admit`       | `agentId`, `door`                                                      | An asking turn is let in; not `off`                                                                                                                                                                                                                     |
| `start`                       | `agentId`, `door`, `working`, `waitedMs`                               | An agent enters the working set after an allowed ask: let in, or in `shadow` an ask that logged `would-wait` (see the grid). `waitedMs` counts from the first queued message, or from the ask for a first prompt, so it can be near zero; not `off`     |
| `direct`                      | `agentId`, `door`, `working`, `waitedMs` only if the agent was in line | A start the queue was told about but not asked; not `off`                                                                                                                                                                                               |
| `ungated`                     | `agentId`, `door`, `working`                                           | Any other start: exempt agents, schedule runs, agent-created prompts that skip the line, starts with no note (door `unknown` or `permission-resume`), or a let-in slot that expired; section [008](008-turn-starts.md) lists the start paths; not `off` |
| `discard`                     | `agentId`, `messageIds`                                                | Queued messages are dropped; not `off`                                                                                                                                                                                                                  |
| `would-close`                 | `agentId`                                                              | The idle-cap pick changes in `shadow` or `working`                                                                                                                                                                                                      |
| `idle-close`                  | `agentId`                                                              | An idle-cap close succeeded; not `off`                                                                                                                                                                                                                  |
| `closed-notice`               | `agentId`                                                              | A finish notice telling a parent its child was closed is queued; not `off`                                                                                                                                                                              |
| `settings-change`             | none                                                                   | The mode changes, including to or from `off`; not at startup                                                                                                                                                                                            |
| `config-error`                | none                                                                   | A changed settings file fails to parse                                                                                                                                                                                                                  |
| `order-stale` / `order-fresh` | none                                                                   | The order file goes stale or fresh; not `off`                                                                                                                                                                                                           |

`waitedMs` alone does not prove the queue held a turn: an ordinary `start` carries it too. A `wait` row for the same agent does.

## Rows per Ask

Each ask (`requestTurnStart`) gets one reason from `decideTurnStart`. This grid gives the rows each reason writes at the ask, and at the start if the agent then starts. With no valid settings or mode `off` the ask returns before deciding and writes nothing, so reason `off` never reaches the log.

| Reason             | `shadow`                                               | `working`                      | `both`       |
| ------------------ | ------------------------------------------------------ | ------------------------------ | ------------ |
| `exempt`           | none; `ungated` (door `exempt`) at start               | same as `shadow`               | as `working` |
| `admit`            | `admit`; `start` at start                              | same as `shadow`               | as `working` |
| `stall-admit`      | `stall-admit`; `start` at start                        | same as `shadow`               | as `working` |
| `already-admitted` | none; the earlier ask's `start` note stands            | same as `shadow`               | as `working` |
| `wait`, first ask  | `would-wait`; the turn is allowed, so `start` at start | `wait`; refused, no start note | as `working` |
| `wait`, later ask  | none; `start` at start                                 | none                           | as `working` |

## Version History

This section is at 0.1.0.

| Version | Date       | Changes                                                                          |
| ------- | ---------- | -------------------------------------------------------------------------------- |
| 0.1.0   | 2026-12-17 | Split from 007; rows per ask reason and mode; `start` includes shadow would-wait |
