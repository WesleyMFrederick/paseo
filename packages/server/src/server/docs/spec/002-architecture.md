# 002. Architecture

**Status:** draft

This section maps the known areas of `packages/server/src` to what it owns and the file to open first. A map entry promises no contract: it tells you where to look. Areas with full contracts link to their section. The repo doc [architecture.md](../../../../../../docs/architecture.md) owns package layering and the WebSocket protocol.

## Spine

Four files wire the daemon together. Paths are relative to `packages/server/src/server/`. The shipped package starts the supervisor (`packages/server/scripts/supervisor-entrypoint.ts`), which runs `daemon-worker.ts` as its worker.

| File                  | Owns                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon-worker.ts`    | Worker process entry                                                                                                                              |
| `bootstrap.ts`        | Builds the services, starts the daemon, runs the shutdown order ([005](005-restart.md))                                                           |
| `websocket-server.ts` | Client connections, the agent message line, push tokens, receipts                                                                                 |
| `session.ts`          | One client session: requests, subscriptions, Git watch list ([004](004-workspace-git-watch.md)); request handlers sit in folders under `session/` |

## Agent Areas

Known areas under `server/agent/`.

| Area                   | Owns                                               | Entry file                                        |
| ---------------------- | -------------------------------------------------- | ------------------------------------------------- |
| Agent manager          | Agent runs, state events, permissions              | `agent-manager.ts`                                |
| Agent storage          | Agent record files                                 | `agent-storage.ts`                                |
| Message line           | Queued messages and delivery                       | `agent-messages/delivery.ts`                      |
| Thread queue           | Working and idle caps ([003](003-thread-queue.md)) | `thread-queue/index.ts`                           |
| Restart recovery       | Resume after restart ([005](005-restart.md))       | `restart-recovery/index.ts`                       |
| Idle cleanup           | Closing idle runtimes                              | `idle-runtime-cleanup/index.ts`                   |
| Finish subscriptions   | Finish notices to parent agents                    | `finish-subscriptions/index.ts`                   |
| Change-request watches | Agent watches on pull requests                     | `change-request-watches/index.ts`                 |
| Create agent           | Agent creation command                             | `create-agent/create.ts`                          |
| Providers              | One adapter per agent provider                     | `provider-registry.ts`, `provider-runtime.ts`     |
| Provider switching     | Moving an agent to another provider                | `provider-switch/index.ts`                        |
| Provider installation  | Installing and updating provider CLIs              | `provider-installation/provider-installations.ts` |
| Timeline               | Agent history items                                | `timeline/index.ts`                               |
| Background work        | Background tasks a provider reports for an agent   | `background-work/index.ts`                        |
| Host operations        | Routing agent tools to connected hosts             | `host-operations/index.ts`                        |
| Tools                  | Paseo tools served to agents                       | `tools/paseo-tools.ts`, `mcp-server.ts`           |

## Other Server Areas

Known areas under `server/`, taken from the folder listing and the services `bootstrap.ts` builds. This is a known-areas map: search the code before you rely on an area being absent.

| Area                                        | Entry file                                                                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authorization                               | `authorization/index.ts`                                                                                                                                                                                                             |
| Auto-archive on merge                       | `auto-archive-on-merge/index.ts`                                                                                                                                                                                                     |
| Browser tools                               | `browser-tools/tools.ts`                                                                                                                                                                                                             |
| Checkout and diff                           | `checkout/status-projection.ts`, `diff/index.ts`, `checkout-diff-manager.ts`                                                                                                                                                         |
| Daemon settings                             | `daemon-config-store.ts`, `persisted-config.ts`                                                                                                                                                                                      |
| Daemon identity                             | `server-id.ts`, `daemon-keypair.ts`, `local-credential.ts`                                                                                                                                                                           |
| Connected hosts                             | `connected-hosts/index.ts`                                                                                                                                                                                                           |
| Creation records                            | `creation/index.ts`                                                                                                                                                                                                                  |
| Daemon self-update                          | `session/daemon/daemon-self-updater.ts`                                                                                                                                                                                              |
| Database (`paseo.db`)                       | `database/index.ts`                                                                                                                                                                                                                  |
| Directory sync                              | `directory-sync/index.ts`                                                                                                                                                                                                            |
| Dictation and speech                        | `dictation/dictation-stream-manager.ts`, `speech/speech-runtime.ts`                                                                                                                                                                  |
| Files: download, explorer, observer, upload | `file-download/token-store.ts`, `file-explorer/service.ts`, `file-observer/index.ts`, `file-upload/index.ts`                                                                                                                         |
| Git mutations                               | `session/git-mutation/git-mutation-service.ts`                                                                                                                                                                                       |
| Hub                                         | `hub/relationship-controller.ts`, `hub/execution-controller.ts`                                                                                                                                                                      |
| Managed processes                           | `managed-processes/managed-processes.ts`                                                                                                                                                                                             |
| Message receipts                            | `message-receipts/index.ts`                                                                                                                                                                                                          |
| Network and tunnels                         | `network/index.ts`, `network-tunnel/index.ts`, `tunnels/manager.ts`                                                                                                                                                                  |
| Orchestration skills                        | `orchestration-skills/index.ts`                                                                                                                                                                                                      |
| Plugins                                     | `plugins/index.ts`                                                                                                                                                                                                                   |
| Push notifications                          | `push/push-service.ts`                                                                                                                                                                                                               |
| Schedules                                   | `schedule/service.ts`                                                                                                                                                                                                                |
| Sync collections                            | `sync/index.ts`                                                                                                                                                                                                                      |
| Relay and web UI                            | `websocket/secure-relay-ingress.ts`, `relay-runtime.ts`, `web-ui.ts`                                                                                                                                                                 |
| Workspace lifecycle                         | `session/workspace-provisioning/workspace-provisioning-service.ts`, `workspace-setup-runtime.ts`, `workspace-archive-service.ts`, `workspace-archive-operations.ts`, `workspace-reconciliation-service.ts`, `workspace-auto-name.ts` |
| Workspace scripts                           | `session/workspace-scripts/workspace-scripts-service.ts`, `workspace-script-runtime-store.ts`, `script-health-monitor.ts`, `script-status-projection.ts`, `workspace-service-port-registry.ts`                                       |
| Workspace labels and runtime store          | `workspace-labels/index.ts`, `workspace-runtime-store/index.ts`                                                                                                                                                                      |
| Workspace registry and Git                  | `workspace-registry.ts`, `workspace-git-service.ts`, `workspace-directory.ts`                                                                                                                                                        |
| Worktrees                                   | `worktree/commands.ts`, `worktree-core.ts`                                                                                                                                                                                           |

Folders left out on purpose: `docs/` (this spec), `daemon-e2e/` and `test-fixtures/` (tests), `migrations/` (one-off data backfills), `pagination/` and `utils/` (shared helpers with no service of their own).

## Package Areas Outside `server/`

Known areas under `packages/server/src/`.

| Area                            | Entry file                                                           |
| ------------------------------- | -------------------------------------------------------------------- |
| Executable lookup               | `executable-resolution/executable-resolution.ts`                     |
| Forge services (GitHub, GitLab) | `services/forge-registry.ts`                                         |
| Tasks                           | `tasks/task-store.ts`                                                |
| Terminals                       | `terminal/terminal-manager.ts`, `terminal/terminal-worker-record.ts` |
| Checkout Git helpers            | `utils/checkout-git.ts`                                              |
| Test helpers                    | `test-utils/vitest-setup.ts`, `server/test-utils/index.ts`           |

## Version History

This section is at 0.4.0.

| Version | Date       | Changes                                                                               |
| ------- | ---------- | ------------------------------------------------------------------------------------- |
| 0.4.0   | 2026-12-17 | Counts removed; a known-areas map, not a complete one                                 |
| 0.3.0   | 2026-12-17 | Rows rebuilt from the `server/` folder listing and the services `bootstrap.ts` builds |
| 0.2.0   | 2026-12-17 | Added missing areas; every row names a file                                           |
| 0.1.0   | 2026-12-17 | First map                                                                             |
