# 006. Home Files

**Status:** draft

This section names the files in the Paseo home folder (`$PASEO_HOME`) that matter to tools outside the daemon, who writes and reads each one, and how it is written. The repo doc [data-model.md](../../../../../../docs/data-model.md) owns the full folder layout and record schemas.

**Sources:** the call sites named per row. Server paths are relative to `packages/server/src/server/`; `supervisor-entrypoint.ts` and `supervisor.ts` are in `packages/server/scripts/`; CLI paths are in `packages/cli/src/`; the desktop path is `packages/desktop/src/daemon/daemon-manager.ts`.

## Files and Owners

"Server" is the daemon worker. "How written" says what a reader can see: an atomic replace (temp file, then rename) is never seen half-written; an append or an in-place rewrite can be.

| File                                                    | Writers                                                                                                          | Readers                                                                      | How written                                      | Source                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------- |
| `paseo.pid`                                             | supervisor (creates it, heartbeat, sets `listen` and `serverId` once the worker listens)                         | CLI and desktop app, to find the running daemon; credential lookup           | created exclusively; updates rewrite it in place | `pid-lock.ts`, `supervisor-entrypoint.ts`, `daemon-files.ts`         |
| `config.json`                                           | server (settings changes); CLI `paseo daemon config set/unset`                                                   | server; supervisor (log options); CLI (log path)                             | atomic replace                                   | `persisted-config.ts` (`savePersistedConfig`, `editPersistedConfig`) |
| `daemon.log` (path set by `log.file.path`)              | supervisor, from the worker's output, with rotation; the server appends a few lines straight to the default path | CLI names the path in errors; desktop app shows the tail of the default path | append                                           | `supervisor.ts`, `daemon-worker.ts`, `daemon-files.ts`               |
| `local-credential`                                      | server at start; deleted first at stop                                                                           | CLI and desktop app (`readLocalCredentialForTarget`)                         | atomic replace, mode `0600`                      | `local-credential.ts`                                                |
| `cli-client-id`                                         | CLI, once                                                                                                        | CLI                                                                          | plain write, mode `0600`                         | CLI `utils/client-id.ts`                                             |
| `hub-credentials.json`                                  | CLI `paseo hub` commands                                                                                         | CLI                                                                          | atomic replace                                   | CLI `commands/hub/credentials.ts`                                    |
| `agents/{cwd dir}/{agentId}.json`                       | server; the folder name is the agent's working directory with separators turned to `-`                           | server                                                                       | atomic replace                                   | `agent/agent-storage.ts`                                             |
| `agent-queues/{agentId}.json`                           | server                                                                                                           | server                                                                       | atomic replace                                   | `agent/agent-messages/internal/json-store.ts`                        |
| `finish-subscriptions.json`                             | server                                                                                                           | server                                                                       | atomic replace                                   | `agent/finish-subscriptions/internal/json-store.ts`                  |
| `change-request-watches.json`                           | server                                                                                                           | server                                                                       | atomic replace                                   | `agent/change-request-watches/index.ts`                              |
| `schedules/{scheduleId}.json`                           | server                                                                                                           | server                                                                       | atomic replace                                   | `schedule/store.ts`                                                  |
| `projects/projects.json`, `projects/workspaces.json`    | server                                                                                                           | server                                                                       | atomic replace                                   | `workspace-registry.ts`                                              |
| `paseo.db`                                              | server                                                                                                           | server                                                                       | SQLite with a write-ahead log                    | `database/internal/daemon-database.ts`                               |
| `thread-queue/settings.json`, `thread-queue/order.json` | outside queue tool                                                                                               | server                                                                       | up to the tool                                   | `agent/thread-queue/index.ts`                                        |
| `thread-queue/state.json`                               | server                                                                                                           | outside queue tool                                                           | atomic replace                                   | `agent/thread-queue/index.ts`                                        |
| `thread-queue/decisions.jsonl`                          | server                                                                                                           | outside queue tool                                                           | append                                           | `agent/thread-queue/index.ts`                                        |

Section [007](007-thread-queue-files.md) owns the thread-queue file shapes.

## Rules for Outside Tools

- **Use the supported tool** — `config.json` changes go through the settings screen or `paseo daemon config`; hub credentials go through `paseo hub`. The two thread-queue input files are the only ones meant for a hand-written or third-party writer
- **Do not edit by hand** — every other file in the table
- **Read whole files** — read an atomically replaced file in one call; for `paseo.pid` and the appended files, expect a partial last write
- **Secret files** — `local-credential`, `daemon-keypair.json`, `hub-relationship`, `hub-credentials.json`, `hosts.json` (each also with a leading dot or a `.suffix`) and the `terminal-worker/` folder hold secrets; the server refuses client file access to them for every client (`daemon-state-guard.ts`, `SECRET_TOP_LEVEL_PREFIXES`)
- **Removed on start** — the server deletes the obsolete `agent-timelines/` folder at start (`bootstrap.ts`)

## Version History

This section is at 0.2.0.

| Version | Date       | Changes                                                                    |
| ------- | ---------- | -------------------------------------------------------------------------- |
| 0.2.0   | 2026-12-17 | Owners per file (writers, readers, how written); supported tool vs by hand |
| 0.1.0   | 2026-12-17 | First contract                                                             |
