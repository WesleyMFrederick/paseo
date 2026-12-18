# 006. Home Files

**Status:** draft

This section names the files in the Paseo home folder (`$PASEO_HOME`) that matter to tools outside the daemon, the functions that write and read each one, their known callers, and how it is written. The repo doc [data-model.md](../../../../../../docs/data-model.md) owns the full folder layout and record schemas.

**Sources:** the functions named per file. Server paths are relative to `packages/server/src/server/`; `supervisor-entrypoint.ts` and `supervisor.ts` are in `packages/server/scripts/`; CLI paths are in `packages/cli/src/`; desktop paths are in `packages/desktop/src/`.

## Files and Owners

Each entry names the functions that touch the file. Any caller of a function can create, change or read the file, so the contract sits on the function. "Known callers" lists the callers found so far, by the process that runs them: worker (the daemon worker), supervisor, terminal worker, command line tool, desktop app. The list may be short: search for the function before you rely on a caller being absent. "Written" says what a reader can see: an atomic replace (temp file, then rename) is never seen half-written; an append or an in-place rewrite can be.

- **`paseo.pid`** — `acquirePidLock` creates it exclusively; `updatePidLock` and the heartbeat (`startPidLockHeartbeat`) rewrite it in place; `releasePidLock` deletes it when the owner matches (`pid-lock.ts`); `readDaemonInstance` and `getPidLockInfo` read it. Known callers: supervisor (acquire, update, heartbeat, release); command line tool and desktop app (`stopDaemonInstance` releases it, in `paseo daemon stop` and the desktop stop; `readDaemonInstance` in status, restart, config, pair, onboard and the desktop manager); worker (`daemon-session.ts`)
- **`config.json`** — `loadPersistedConfig` writes defaults when the file is missing, so any caller can create it; `savePersistedConfig`, `savePersistedConfigAsync` and `editPersistedConfig` replace it (`persisted-config.ts`); `readDaemonLogPath` reads the log path (`daemon-files.ts`). Written by atomic replace. Known callers: worker (settings store, `config.ts`); supervisor (`loadPersistedConfig` at start); command line tool (`paseo daemon config set/unset`, `set-password`, `onboard`, and `pair` when it turns relay on with no daemon running)
- **`daemon.log`** (path set by `log.file.path`) — appended by the supervisor from the worker's output, with rotation; the worker appends a few lines to the default path (`daemon-worker.ts`); `daemonLogPath` and `readDaemonLogPath` name it. Known readers: command line tool (in errors); desktop app (shows the tail of the default path)
- **`local-credential`** — `writeLocalCredential` replaces it atomically, mode `0600`; `deleteLocalCredential` removes it; `readLocalCredentialForTarget` reads it (`local-credential.ts`). Known callers: worker (write at start, delete first at stop); command line tool and desktop app (read)
- **`server-id`, `daemon-keypair.json`** — `getOrCreateServerId` and `loadOrCreateDaemonKeyPair` create them when missing. `generateLocalPairingOffer` calls both when relay is on. Known callers: worker (`bootstrap.ts`, `daemon-session.ts`); command line tool (`paseo daemon pair` with no daemon running)
- **`cli-client-id`** — `getOrCreateCliClientId` writes it once, mode `0600` (command line tool `utils/client-id.ts`). Known callers: command line tool
- **`hub-credentials.json`** — written by atomic replace by the `paseo hub` commands (command line tool `commands/hub/credentials.ts`). Known callers: command line tool
- **`terminal-worker/{pid}.json`, `terminal-worker/closing-{recordId}.json`** — `writeTerminalWorkerRecord` replaces a worker's record atomically, mode `0600`; `reapTerminalWorkers` reads records, retires them and writes a closing record when it cannot confirm every process gone; `retryUnconfirmedTerminalCleanup` retries closing records (`terminal/`). Known callers: terminal worker (its own record); worker (reaps); supervisor (reaps at start); command line tool (`paseo daemon stop` unless `--keep-terminals`; `paseo daemon restart` with kill terminals); desktop app (its stop, through `stopDaemonInstance`)
- **`desktop-attachments/`** — written by the desktop app (`features/attachments.ts`); the worker serves it as client-readable content (`daemon-state-guard.ts`)
- **`thread-queue/`** — see section [007](007-thread-queue-files.md): the settings and order files are written by an outside queue tool and read by the worker; the worker writes `state.json` (atomic replace) and appends `decisions.jsonl`

**Other paths.** This section does not describe these, and the spec makes no claim about who reads or writes them: `agents/`, `agent-queues/`, `agent-requests/`, `creations/`, `finish-subscriptions.json`, `change-request-watches.json`, `schedules/`, `projects/`, `paseo.db`, `plugins/`, `plugin-settings/`, `cache/`, `runtime/`, `opencode-home/`, `models/`, `uploads/`, `paseo-attachments/`, `worktrees/`, `hosts.json`, `hub-relationship.json`, `push-tokens.json`, `terminal-worker/sock`, `terminal-worker.log`.

## Rules for Outside Tools

- **Use the supported tool** — `config.json` changes go through the settings screen or `paseo daemon config` (or the other command line commands in its entry); hub credentials go through `paseo hub`. The two thread-queue input files are meant for a hand-written or third-party writer
- **Do not edit by hand** — the other files above, and the other paths
- **Read whole files** — read an atomically replaced file in one call; for `paseo.pid` and the appended files, expect a partial last write
- **Secret files** — `local-credential`, `daemon-keypair.json`, `hub-relationship`, `hub-credentials.json`, `hosts.json` (each also with a leading dot or a `.suffix`) and the `terminal-worker/` folder hold secrets; the server refuses client file access to them (`daemon-state-guard.ts`, `SECRET_TOP_LEVEL_PREFIXES`)
- **Removed on start** — the server deletes the obsolete `agent-timelines/` folder at start (`bootstrap.ts`)

## Version History

This section is at 0.4.0.

| Version | Date       | Changes                                                                      |
| ------- | ---------- | ---------------------------------------------------------------------------- |
| 0.4.0   | 2026-12-17 | Keyed on functions with known callers by process; no claim on other paths    |
| 0.3.0   | 2026-12-17 | Rows rebuilt from every home path the source builds; server-only paths named |
| 0.2.0   | 2026-12-17 | Owners per file (writers, readers, how written); supported tool vs by hand   |
| 0.1.0   | 2026-12-17 | First contract                                                               |
