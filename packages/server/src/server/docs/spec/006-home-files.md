# 006. Home Files

**Status:** draft

This section names the files in the Paseo home folder (`$PASEO_HOME`) that matter to tools outside the daemon, the functions that own each one, what it is for, and their known callers. The repo doc [data-model.md](../../../../../../docs/data-model.md) owns the full folder layout and record schemas.

**Sources:** the functions named per file. Server paths are relative to `packages/server/src/server/`; `supervisor-entrypoint.ts` and `supervisor.ts` are in `packages/server/scripts/`; CLI paths are in `packages/cli/src/`; desktop paths are in `packages/desktop/src/`.

## Files and Owners

Each entry names the functions that own the file and what the file is for. Any caller of a function can create, change or read the file, so the contract sits on the function: read it for how and when the file is written. "Known callers" lists the callers found so far, by the process that runs them: worker (the daemon worker), supervisor, terminal worker, command line tool, desktop app. The list may be short: search for the function before you rely on a caller being absent.

- **`paseo.pid`** — the daemon's lock and instance record. `acquirePidLock` takes it; `updatePidLock` rewrites it in place; the heartbeat (`startPidLockHeartbeat`, `refreshPidLock`) only touches its modified time; `releasePidLock` deletes it (`pid-lock.ts`); `readDaemonInstance` and `getPidLockInfo` read it. Known callers: supervisor (acquire, update, heartbeat, release); command line tool and desktop app (`stopDaemonInstance` releases it, in `paseo daemon stop` and the desktop stop; `readDaemonInstance` in status, restart, config, pair, onboard and the desktop manager); worker (`daemon-session.ts`)
- **`config.json`** — the daemon's persisted settings. `loadPersistedConfig` reads it and can write defaults; `savePersistedConfig`, `savePersistedConfigAsync` and `editPersistedConfig` write it (`persisted-config.ts`); `readDaemonLogPath` reads the log path (`daemon-files.ts`). Known callers: worker (settings store, `config.ts`); supervisor (`loadPersistedConfig`); command line tool (`paseo daemon config set/unset`, `set-password`, `onboard`, `pair`)
- **`daemon.log`** (path set by `log.file.path`) — the daemon's log. The supervisor appends to it; the worker appends a few lines to the default path (`daemon-worker.ts`); `daemonLogPath` and `readDaemonLogPath` name it. Known readers: command line tool (in errors); desktop app (shows the tail of the default path)
- **`local-credential`** — the credential local clients use to reach the daemon. `writeLocalCredential` writes it; `deleteLocalCredential` removes it; `readLocalCredentialForTarget` reads it (`local-credential.ts`). Known callers: worker (write, and delete first at stop); command line tool and desktop app (read)
- **`server-id`, `daemon-keypair.json`** — the daemon's identity and relay key pair. `getOrCreateServerId` and `loadOrCreateDaemonKeyPair` own them. `generateLocalPairingOffer` calls both when relay is on. Known callers: worker (`bootstrap.ts`, `daemon-session.ts`); command line tool (`paseo daemon pair`)
- **`cli-client-id`** — the command line tool's client id. `getOrCreateCliClientId` owns it (command line tool `utils/client-id.ts`). Known callers: command line tool
- **`hub-credentials.json`** — hub sign-in credentials, owned by the `paseo hub` commands (command line tool `commands/hub/credentials.ts`). Known callers: command line tool
- **`terminal-worker/{pid}.json`, `terminal-worker/closing-{recordId}.json`** — records of terminal worker processes, used to clean up leftover terminals. `writeTerminalWorkerRecord` writes a worker's record; `reapTerminalWorkers` reads records, retires them and can write a closing record; `retryUnconfirmedTerminalCleanup` retries closing records (`terminal/`). Known callers: terminal worker (its own record); worker (`worker-terminal-manager.ts` reaps). The supervisor and the desktop app's stop can reap leftover terminals; so can `paseo daemon stop` and `paseo daemon restart` with kill terminals. A stop that keeps terminals does not (`closeLeftoverTerminals`)
- **`desktop-attachments/`** — files the desktop app attaches (`features/attachments.ts`); the worker serves it as client-readable content (`daemon-state-guard.ts`)
- **`workspace-git-watch/settings.json`** — the switch for the Git watch in-use filter, written by hand or an outside tool. `createWorkspaceGitWatchSettingsReader` reads it every 30 seconds (`session/workspace-git-observer/workspace-git-watch-policy.ts`); see section [004](004-workspace-git-watch.md#In-Use%20Filter)
- **`thread-queue/`** — see section [007](007-thread-queue-files.md): the settings and order files are written by an outside queue tool and read by the worker; the worker writes `state.json` (atomic replace) and appends `decisions.jsonl`

**Other paths.** This section does not describe these: `agents/`, `agent-queues/`, `agent-requests/`, `creations/`, `finish-subscriptions.json`, `change-request-watches.json`, `schedules/`, `projects/`, `paseo.db`, `plugins/`, `plugin-settings/`, `cache/`, `runtime/`, `opencode-home/`, `models/`, `uploads/`, `paseo-attachments/`, `worktrees/`, `hosts.json`, `hub-relationship.json`, `push-tokens.json`, `terminal-worker/sock`, `terminal-worker.log`.

## Rules for Outside Tools

- **Use the supported tool** — `config.json` changes go through the settings screen or `paseo daemon config` (or the other command line commands in its entry); hub credentials go through `paseo hub`. The two thread-queue input files and `workspace-git-watch/settings.json` are meant for a hand-written or third-party writer
- **Do not edit by hand** — the other files above, and the other paths
- **Read whole files** — read an atomically replaced file in one call; for `paseo.pid` and the appended files, expect a partial last write
- **Secret files** — `local-credential`, `daemon-keypair.json`, `hub-relationship`, `hub-credentials.json`, `hosts.json` (each also with a leading dot or a `.suffix`) and the `terminal-worker/` folder hold secrets; the server refuses client file access to them (`daemon-state-guard.ts`, `isBlanketBannedSecret`)
- **Removed on start** — the server deletes the obsolete `agent-timelines/` folder at start (`bootstrap.ts`)

## Version History

This section is at 0.6.0.

| Version | Date       | Changes                                                                                                  |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------- |
| 0.6.0   | 2026-12-18 | Git watch filter settings file                                                                           |
| 0.5.0   | 2026-12-17 | Write-manner words cut; each file names its owner functions and purpose; heartbeat only touches the time |
| 0.4.0   | 2026-12-17 | Keyed on functions with known callers by process; no claim on other paths                                |
| 0.3.0   | 2026-12-17 | Rows rebuilt from every home path the source builds; server-only paths named                             |
| 0.2.0   | 2026-12-17 | Owners per file (writers, readers, how written); supported tool vs by hand                               |
| 0.1.0   | 2026-12-17 | First contract                                                                                           |
