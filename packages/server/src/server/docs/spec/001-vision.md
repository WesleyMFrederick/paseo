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

The server never decides agent order on its own.

- Not a scheduler of agent priority — an outside tool writes the order file (section [003](003-thread-queue.md))
- Not a model host — providers run the models
- Not a client — it renders no user interface (UI)

## Core Guarantees

These guarantees hold for every caller.

| Guarantee                           | Description                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------- |
| **Saved before acknowledged**       | A queued message is on disk before its sender gets a receipt                |
| **Fail open on the thread queue**   | A thread-queue error lets the turn start and logs the error                 |
| **No queue files without settings** | With no thread-queue settings file, the daemon writes no thread-queue files |
| **Watch on demand**                 | The daemon watches a workspace's Git state only while a client asks for it  |
| **Recovery is opt-in**              | A restart resumes interrupted agents only when the host config enables it   |

Sources, relative to `packages/server/src/server/`: `agent/agent-messages/delivery.ts` (`enqueue` awaits the save before it returns the receipt; `mayStartTurn`), `agent/thread-queue/index.ts` (`createThreadQueue`), `session.ts` (`reconcileWorkspaceGitObservers`), `bootstrap.ts` (`createRestartRecovery` call).

## Success Measures

The server succeeds when agents and tools can trust its files and its gates.

| Measure                                        | Target |
| ---------------------------------------------- | ------ |
| Lost queued messages across a graceful restart | 0      |
| Turns blocked by a thread-queue file error     | 0      |
| Git watches for workspaces no client shows     | 0      |

## Version History

The vision is at 0.1.0.

| Version | Date       | Changes      |
| ------- | ---------- | ------------ |
| 0.1.0   | 2026-12-17 | First vision |
