# 002. Architecture

**Status:** draft

This section maps each area of `packages/server/src` to what it owns and the file to open first. A map entry promises no contract: it tells you where to look. Areas with full contracts link to their section. The repo doc [architecture.md](../../../../../../docs/architecture.md) owns package layering and the WebSocket protocol.

## Spine

Four files wire the daemon together. Paths are relative to `packages/server/src/server/`.

| File                  | Owns                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| `daemon-worker.ts`    | Process entry; log file                                                                         |
| `bootstrap.ts`        | Builds every service, starts the daemon, runs the shutdown order ([005](005-restart.md))        |
| `websocket-server.ts` | Client connections, the agent message line, push tokens, receipts                               |
| `session.ts`          | One client session: requests, subscriptions, Git watch list ([004](004-workspace-git-watch.md)) |

## Agent Areas

All under `server/agent/`.

| Area                   | Owns                                               | Entry file                              |
| ---------------------- | -------------------------------------------------- | --------------------------------------- |
| Agent manager          | Agent runs, state events, permissions              | `agent-manager.ts`                      |
| Agent storage          | Agent record files                                 | `agent-storage.ts`                      |
| Message line           | Queued messages and delivery                       | `agent-messages/delivery.ts`            |
| Thread queue           | Working and idle caps ([003](003-thread-queue.md)) | `thread-queue/index.ts`                 |
| Restart recovery       | Resume after restart ([005](005-restart.md))       | `restart-recovery/index.ts`             |
| Idle cleanup           | Closing idle runtimes                              | `idle-runtime-cleanup/index.ts`         |
| Finish subscriptions   | Finish notices to parent agents                    | `finish-subscriptions/index.ts`         |
| Change-request watches | Agent watches on pull requests                     | `change-request-watches/index.ts`       |
| Create agent           | Agent creation command                             | `create-agent/create.ts`                |
| Providers              | One adapter per agent provider                     | `providers/`                            |
| Tools                  | Paseo tools served to agents                       | `tools/paseo-tools.ts`, `mcp-server.ts` |

## Other Server Areas

All under `server/`.

| Area                                        | Entry file                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Authorization                               | `authorization/index.ts`                                                                                     |
| Auto-archive on merge                       | `auto-archive-on-merge/index.ts`                                                                             |
| Browser tools                               | `browser-tools/tools.ts`                                                                                     |
| Checkout and diff                           | `checkout/status-projection.ts`, `diff/index.ts`                                                             |
| Connected hosts                             | `connected-hosts/index.ts`                                                                                   |
| Creation records                            | `creation/index.ts`                                                                                          |
| Database (`paseo.db`)                       | `database/index.ts`                                                                                          |
| Dictation and speech                        | `dictation/dictation-stream-manager.ts`, `speech/speech-runtime.ts`                                          |
| Files: download, explorer, observer, upload | `file-download/token-store.ts`, `file-explorer/service.ts`, `file-observer/index.ts`, `file-upload/index.ts` |
| Hub                                         | `hub/relationship-controller.ts`, `hub/execution-controller.ts`                                              |
| Managed processes                           | `managed-processes/managed-processes.ts`                                                                     |
| Network and tunnels                         | `network/index.ts`, `network-tunnel/index.ts`, `tunnels/manager.ts`                                          |
| Plugins                                     | `plugins/`                                                                                                   |
| Push notifications                          | `push/push-service.ts`                                                                                       |
| Schedules                                   | `schedule/service.ts`                                                                                        |
| Session helpers                             | `session/` (one folder per session concern)                                                                  |
| Sync collections                            | `sync/index.ts`                                                                                              |
| Relay sockets                               | `websocket/secure-relay-ingress.ts`                                                                          |
| Workspace labels and runtime store          | `workspace-labels/index.ts`, `workspace-runtime-store/index.ts`                                              |
| Workspace registry and Git                  | `workspace-registry.ts`, `workspace-git-service.ts`, `workspace-directory.ts`                                |
| Worktrees                                   | `worktree/commands.ts`, `worktree-core.ts`                                                                   |

## Package Areas Outside `server/`

All under `packages/server/src/`.

| Area                            | Entry file                                          |
| ------------------------------- | --------------------------------------------------- |
| Executable lookup               | `executable-resolution/executable-resolution.ts`    |
| Forge services (GitHub, GitLab) | `services/forge-registry.ts`                        |
| Tasks                           | `tasks/task-store.ts`                               |
| Terminals                       | `terminal/` (worker in `terminal-worker-record.ts`) |
| Shared helpers, worktree Git    | `utils/`                                            |

## Version History

This section is at 0.1.0.

| Version | Date       | Changes   |
| ------- | ---------- | --------- |
| 0.1.0   | 2026-12-17 | First map |
