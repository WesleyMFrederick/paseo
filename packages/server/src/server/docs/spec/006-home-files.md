# 006. Home Files

**Status:** draft

This section names the files in the Paseo home folder (`$PASEO_HOME`) that matter to tools outside the daemon, and who writes each one. The repo doc [data-model.md](../../../../../../docs/data-model.md) owns the full folder layout and record schemas; this section adds the writer, the outside readers, and the fork's additions.

**Sources:** the `join(paseoHome, …)` call sites named per row; `daemon-files.ts` (`readDaemonInstance`, `readDaemonLogPath`); `daemon-state-guard.ts` (`DaemonStateGuard`). Paths are relative to `packages/server/src/server/`.

## Files Outside Tools Read

The daemon writes each file below. Two thread-queue files are the only ones an outside tool writes.

| File                           | Writer                                   | Outside readers                             | Source                                              |
| ------------------------------ | ---------------------------------------- | ------------------------------------------- | --------------------------------------------------- |
| `paseo.pid`                    | daemon at start                          | CLI, to find the running daemon             | `pid-lock.ts`, `daemon-files.ts`                    |
| `config.json`                  | daemon and settings UI                   | CLI, for the log path                       | `persisted-config.ts`, `daemon-files.ts`            |
| `daemon.log`                   | daemon worker; path set by `config.json` | CLI diagnostics                             | `daemon-worker.ts`                                  |
| `agents/{cwd}/{agentId}.json`  | daemon                                   | none in this repo                           | `config.ts`                                         |
| `agent-queues/{agentId}.json`  | daemon                                   | none in this repo                           | `agent/agent-messages/internal/json-store.ts`       |
| `finish-subscriptions.json`    | daemon                                   | none in this repo                           | `agent/finish-subscriptions/internal/json-store.ts` |
| `change-request-watches.json`  | daemon                                   | none in this repo                           | `agent/change-request-watches/index.ts`             |
| `schedules/{scheduleId}.json`  | daemon                                   | none in this repo                           | `schedule/service.ts`                               |
| `projects/`                    | daemon                                   | none in this repo                           | `workspace-registry-bootstrap.ts`                   |
| `paseo.db`                     | daemon                                   | none supported; SQLite with write-ahead log | `bootstrap.ts`                                      |
| `thread-queue/settings.json`   | **outside tool**                         | daemon                                      | `bootstrap.ts`                                      |
| `thread-queue/order.json`      | **outside tool**                         | daemon                                      | `bootstrap.ts`                                      |
| `thread-queue/state.json`      | daemon                                   | outside queue tool                          | `agent/thread-queue/index.ts`                       |
| `thread-queue/decisions.jsonl` | daemon                                   | outside queue tool                          | `agent/thread-queue/index.ts`                       |

Section [003](003-thread-queue.md) owns the thread-queue file shapes.

## Rules for Outside Tools

These rules follow from how the daemon writes and guards the folder.

- **Read, do not write** — only the two thread-queue input files take outside writes
- **Expect atomic swaps** — stores write a temp file, then rename it into place; read the whole file each time
- **Secret files** — `local-credential`, `daemon-keypair.json`, `hub-relationship*`, `hosts.json` and `terminal-worker/` hold secrets; the daemon refuses client file access to them (`SECRET_TOP_LEVEL_PREFIXES`)
- **Removed on start** — the daemon deletes the old `agent-timelines/` folder at start (`bootstrap.ts`)

## Version History

This section is at 0.1.0.

| Version | Date       | Changes        |
| ------- | ---------- | -------------- |
| 0.1.0   | 2026-12-17 | First contract |
