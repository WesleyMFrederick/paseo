# 001. Vision

**Status:** draft

## What the Server Is

The server is the Paseo daemon: one long-running process per Paseo home folder that runs coding agents and serves clients. Clients are the mobile app, the web and desktop app, the command-line interface (CLI), and agents that call Paseo tools. The product doc owns the user-facing story: [product.md](../../../../../../docs/product.md).

### What the Server Owns

The daemon owns agent runs, their saved state, and the live updates clients see.

- **Agent lifecycle** — create, prompt, stop, archive, and reopen agents through provider adapters
- **Message delivery** — queue messages between agents and deliver each one when its recipient may take it
- **Workspaces** — the project and workspace registries, Git status, and worktrees
- **Persistence** — files and one database under the Paseo home folder
- **Client protocol** — WebSocket sessions, the relay, and the Model Context Protocol (MCP) tool server

### What the Server Is Not

The server takes agent priority from an outside order file; it does not rank agents itself.

- Not a ranker of agents — an outside tool writes the order file (section [003](003-thread-queue.md))
- Not a model host — providers run the models
- Not a client — it renders no user interface (UI)

## Core Guarantees

Each guarantee names the case it covers.

| Guarantee                         | Description                                                                                                                                                                                  |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Saved before acknowledged**     | A queued message is on disk before its sender gets a receipt; a failed save returns an error instead                                                                                         |
| **Fail open on the thread queue** | A thread-queue error allows the asking turn to start and is reported                                                                                                                         |
| **Quiet without settings**        | While no thread-queue settings file has existed, the daemon writes no thread-queue files; a removed or bad settings file adds a row to the decision log (section [003](003-thread-queue.md)) |
| **Session watch on demand**       | A client session observes a workspace's Git state only while that client asks for it; the shared Git service and project-root watches outlive it (section [004](004-workspace-git-watch.md)) |
| **Continuation is opt-in**        | A restart continues interrupted agents on its own only when the host config enables it; a saved queued message can still start a turn (section [005](005-restart.md))                        |

Sources, relative to `packages/server/src/server/`: `agent/agent-messages/delivery.ts` (`enqueue` awaits the save before it returns the receipt; `mayStartTurn`), `agent/thread-queue/index.ts` (`activeSettings`), `session.ts` (`reconcileWorkspaceGitObservers`), `bootstrap.ts` (`createRestartRecovery` call).

## Success Measures

The server succeeds when agents and tools can trust its files and its gates.

| Measure                                               | Target |
| ----------------------------------------------------- | ------ |
| Lost queued messages across a graceful restart        | 0      |
| Turns blocked by a thread-queue file error            | 0      |
| Session Git watches for workspaces no client asks for | 0      |

## Version History

The vision is at 0.3.0.

| Version | Date       | Changes                                       |
| ------- | ---------- | --------------------------------------------- |
| 0.3.0   | 2026-12-17 | Fail-open row: the queue allows a start       |
| 0.2.0   | 2026-12-17 | Narrowed four guarantees to the cases covered |
| 0.1.0   | 2026-12-17 | First vision                                  |
