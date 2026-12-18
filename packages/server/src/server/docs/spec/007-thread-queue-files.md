# 007. Thread Queue Files

**Status:** draft

This section owns the files of the thread queue (section [003](003-thread-queue.md)) and the shape of its decision log. An outside tool writes the settings and order files; the daemon reads those two and never writes them.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `publish`, `row`, `noteAgentState`), `agent/thread-queue/decide.ts`, `bootstrap.ts` (`createThreadQueue` call). Paths are relative to `packages/server/src/server/`.

## Files

All files live in `$PASEO_HOME/thread-queue/`. The daemon reads the settings file on each queue call, so a change takes effect without a restart.

| File              | Writer                 | Reader        | Shape                                                                                       |
| ----------------- | ---------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `settings.json`   | outside tool           | daemon        | `version: 1`, `mode`, `workingCap` (positive integer), `idleCap` (integer, zero or more)    |
| `order.json`      | outside tool           | daemon        | `version: 1`, `writtenAt`, `exemptAgentIds`, `ranks` (agent id to number; lower goes first) |
| `state.json`      | daemon, atomic replace | outside tools | working, held, waiting with place, idle cap and next close, `orderStale`                    |
| `decisions.jsonl` | daemon, append         | outside tools | one row per event; see Decision Log                                                         |

- **No settings file at startup** — the queue is off; the daemon writes nothing while the file stays absent. The daemon does not create the folder; a write into a missing folder fails and is logged
- **Settings file removed** — the queue turns off; if the mode was not `off`, the daemon appends a `settings-change` row
- **Bad settings file** — treated as no settings; the daemon appends a `config-error` row each time the file's contents change
- **Stale order** — an order file older than 5 minutes (`ORDER_STALE_MS`) still applies; the daemon appends `order-stale` when it goes stale and `order-fresh` when it recovers. An order file that does not parse counts as no order
- **File errors** — logged as `Thread queue file operation failed`; a failed read or write does not stop a turn

## State File Writes

`publish` writes `state.json` and returns early while no settings file parses. Its callers (`findReferences` on `publish`, 7 call sites) give these triggers:

| Trigger                                                                          | Modes          |
| -------------------------------------------------------------------------------- | -------------- |
| The settings file changes (`activeSettings`)                                     | all, `off` too |
| A let-in slot expires or the order file changes or goes stale (`activeSettings`) | not `off`      |
| A turn first waits, is let in, or the line shrinks (`requestTurnStart`)          | not `off`      |
| An agent enters or leaves the working set (`noteAgentState`)                     | all, `off` too |
| Each idle cleanup pass (`pickIdleToClose`)                                       | all, `off` too |
| An idle-cap close succeeds (`noteIdleClosed`)                                    | not `off`      |

So with a valid `off` settings file the snapshot still refreshes on work changes and cleanup passes; a fresh `writtenAt` does not mean the queue turned on.

## Decision Log

Every row is written by `row` in `agent/thread-queue/index.ts` (10 call sites). Every row has `ts`, `event`, `mode` and `rank`. `mode` is `off` when no settings parse; `rank` is `null` when the row has no agent or the agent is unranked. `cap` is present while a settings file parses, so `config-error` rows and a `settings-change` to no settings lack it.

| Event                         | Extra fields                                                           | Written when                                                                                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wait` / `would-wait`         | `agentId`, `door`                                                      | A turn first waits (`would-wait` in `shadow`); not `off`                                                                                                                                                                                                |
| `admit` / `stall-admit`       | `agentId`, `door`                                                      | An asking turn is let in; not `off`                                                                                                                                                                                                                     |
| `start`                       | `agentId`, `door`, `working`, `waitedMs`                               | A let-in agent starts working; `waitedMs` counts from the first queued message, or from the ask for a first prompt, so it can be near zero; not `off`                                                                                                   |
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

## Version History

This section is at 0.2.0.

| Version | Date       | Changes                                                                    |
| ------- | ---------- | -------------------------------------------------------------------------- |
| 0.2.0   | 2026-12-17 | Row fields per event and state writes per trigger, rebuilt from call sites |
| 0.1.0   | 2026-12-17 | Split from 003; row fields narrowed to the code                            |
