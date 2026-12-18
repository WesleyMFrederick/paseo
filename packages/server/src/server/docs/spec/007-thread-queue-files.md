# 007. Thread Queue Files

**Status:** draft

This section owns the files of the thread queue (section [003](003-thread-queue.md)) and the shape of its decision log. An outside tool writes the settings and order files; the daemon reads those two and never writes them.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `row`, `noteAgentState`), `agent/thread-queue/decide.ts`, `bootstrap.ts` (`createThreadQueue` call). Paths are relative to `packages/server/src/server/`.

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
- **`state.json`** — written only while a settings file parses; mode `off` writes it once when the settings change
- **Stale order** — an order file older than 5 minutes (`ORDER_STALE_MS`) still applies; the daemon appends `order-stale` when it goes stale and `order-fresh` when it recovers. An order file that does not parse counts as no order
- **File errors** — logged as `Thread queue file operation failed`; a failed read or write does not stop a turn

## Decision Log

Every row has `ts`, `event`, `mode` and `rank`. `mode` is `off` when no settings parse; `rank` is `null` when the row has no agent or the agent is unranked. Other fields:

- `cap` — present only while a settings file parses
- `agentId` — present on every event except `settings-change`, `config-error`, `order-stale` and `order-fresh`
- `door` — on `wait`, `would-wait`, `admit`, `stall-admit`, `start`, `direct` and `ungated`
- `working` — on `start`, `direct` and `ungated`
- `waitedMs` — on `start`, `direct` and `ungated`, only when the queue saw the agent waiting
- `messageIds` — on `discard`

Rows other than `settings-change` and `config-error` are written only while the mode is not `off`.

| Event                              | When                                                            |
| ---------------------------------- | --------------------------------------------------------------- |
| `wait` / `would-wait`              | A turn first waits (or would, in `shadow`)                      |
| `admit` / `stall-admit`            | An asking turn is let in                                        |
| `start` / `direct` / `ungated`     | An agent enters the working set                                 |
| `discard`                          | Queued messages are dropped                                     |
| `would-close` / `idle-close`       | An idle-cap pick is logged, or an idle-cap close succeeded      |
| `closed-notice`                    | A finish notice telling a parent its child was closed is queued |
| `settings-change` / `config-error` | The mode changes, or a changed settings file fails to parse     |
| `order-stale` / `order-fresh`      | The order file goes stale or fresh                              |

## Version History

This section is at 0.1.0.

| Version | Date       | Changes                                         |
| ------- | ---------- | ----------------------------------------------- |
| 0.1.0   | 2026-12-17 | Split from 003; row fields narrowed to the code |
