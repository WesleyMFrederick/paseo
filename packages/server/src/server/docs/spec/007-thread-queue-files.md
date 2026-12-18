# 007. Thread Queue Files

**Status:** draft

This section owns the files of the thread queue (section [003](003-thread-queue.md)). Section [009](009-thread-queue-log.md) owns the rows of its decision log. An outside tool writes the settings and order files; the daemon reads those two and never writes them.

**Sources:** `agent/thread-queue/index.ts` (`createThreadQueue`, `activeSettings`, `refreshOrder`, `publish`), `bootstrap.ts` (`createThreadQueue` call). Paths are relative to `packages/server/src/server/`.

## Files

All files live in `$PASEO_HOME/thread-queue/`. The daemon reads the settings file from `activeSettings`, which the asking and logging calls run; a mode change needs no restart.

| File              | Writer                 | Reader        | Shape                                                                                       |
| ----------------- | ---------------------- | ------------- | ------------------------------------------------------------------------------------------- |
| `settings.json`   | outside tool           | daemon        | `version: 1`, `mode`, `workingCap` (positive integer), `idleCap` (integer, zero or more)    |
| `order.json`      | outside tool           | daemon        | `version: 1`, `writtenAt`, `exemptAgentIds`, `ranks` (agent id to number; lower goes first) |
| `state.json`      | daemon, atomic replace | outside tools | working, held, waiting with place, idle cap and next close, `orderStale`                    |
| `decisions.jsonl` | daemon, append         | outside tools | one row per event; see section [009](009-thread-queue-log.md)                               |

- **No settings file at startup** — the queue is off. The daemon does not create the folder; a write into a missing folder fails and is logged
- **Settings file removed** — the queue turns off; if the mode was not `off`, the daemon appends a `settings-change` row
- **Bad settings file** — treated as no settings; the daemon appends a `config-error` row when it reads a changed bad file, at startup too
- **Stale order** — an order file whose `writtenAt` is older than 5 minutes (`ORDER_STALE_MS`) still applies; see `refreshOrder` for when the `order-stale` and `order-fresh` rows are written. An order file that does not parse counts as no order
- **File errors** — logged as `Thread queue file operation failed`; a failed read or write does not stop a turn

## State File Writes

`state.json` is a snapshot that `publish` rewrites when valid settings are read; it can lag the settings file. A removed or broken settings file leaves the last snapshot in place. With a valid `off` file the snapshot can still refresh, so a fresh `writtenAt` does not mean the queue is on. Read the callers of `publish` for when it is rewritten.

## Version History

This section is at 0.4.0.

| Version | Date       | Changes                                                                     |
| ------- | ---------- | --------------------------------------------------------------------------- |
| 0.4.0   | 2026-12-17 | State-write table cut; snapshot can lag; order rows point at `refreshOrder` |
| 0.3.0   | 2026-12-17 | Decision log moved to 009                                                   |
| 0.2.0   | 2026-12-17 | Row fields per event and state writes per trigger, rebuilt from call sites  |
| 0.1.0   | 2026-12-17 | Split from 003; row fields narrowed to the code                             |
