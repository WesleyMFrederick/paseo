# 007. Thread Queue Files

**Status:** draft

This section owns the files of the thread queue (section [003](003-thread-queue.md)). Section [009](009-thread-queue-log.md) owns the rows of its decision log. An outside tool writes the settings and order files; the daemon reads those two and never writes them.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `publish`, `noteAgentState`), `bootstrap.ts` (`createThreadQueue` call). Paths are relative to `packages/server/src/server/`.

## Files

All files live in `$PASEO_HOME/thread-queue/`. The daemon reads the settings file on each queue call, so a change takes effect without a restart.

| File              | Writer                 | Reader        | Shape                                                                                       |
| ----------------- | ---------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `settings.json`   | outside tool           | daemon        | `version: 1`, `mode`, `workingCap` (positive integer), `idleCap` (integer, zero or more)    |
| `order.json`      | outside tool           | daemon        | `version: 1`, `writtenAt`, `exemptAgentIds`, `ranks` (agent id to number; lower goes first) |
| `state.json`      | daemon, atomic replace | outside tools | working, held, waiting with place, idle cap and next close, `orderStale`                    |
| `decisions.jsonl` | daemon, append         | outside tools | one row per event; see section [009](009-thread-queue-log.md)                               |

- **No settings file at startup** — the queue is off; the daemon writes nothing while the file stays absent. The daemon does not create the folder; a write into a missing folder fails and is logged
- **Settings file removed** — the queue turns off; if the mode was not `off`, the daemon appends a `settings-change` row
- **Bad settings file** — treated as no settings; the daemon appends a `config-error` row each time the file's contents change
- **Stale order** — an order file older than 5 minutes (`ORDER_STALE_MS`) still applies; the daemon appends `order-stale` when it goes stale and `order-fresh` when it recovers. An order file that does not parse counts as no order
- **File errors** — logged as `Thread queue file operation failed`; a failed read or write does not stop a turn

## State File Writes

`publish` writes `state.json` and returns early while no settings file parses. These are all of its callers:

| Trigger                                                                          | Modes          |
| -------------------------------------------------------------------------------- | -------------- |
| The settings file changes (`activeSettings`)                                     | all, `off` too |
| A let-in slot expires or the order file changes or goes stale (`activeSettings`) | not `off`      |
| A turn first waits, is let in, or the line shrinks (`requestTurnStart`)          | not `off`      |
| An agent enters or leaves the working set (`noteAgentState`)                     | all, `off` too |
| Each idle cleanup pass (`pickIdleToClose`)                                       | all, `off` too |
| An idle-cap close succeeds (`noteIdleClosed`)                                    | not `off`      |

So with a valid `off` settings file the snapshot still refreshes on work changes and cleanup passes; a fresh `writtenAt` does not mean the queue turned on.

## Version History

This section is at 0.3.0.

| Version | Date       | Changes                                                                    |
| ------- | ---------- | -------------------------------------------------------------------------- |
| 0.3.0   | 2026-12-17 | Decision log moved to 009                                                  |
| 0.2.0   | 2026-12-17 | Row fields per event and state writes per trigger, rebuilt from call sites |
| 0.1.0   | 2026-12-17 | Split from 003; row fields narrowed to the code                            |
