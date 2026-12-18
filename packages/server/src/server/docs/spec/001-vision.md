# 001. Vision

**Status:** draft

## What the Server Is

The server is the Paseo daemon: one long-running process per Paseo home folder that runs coding agents and serves clients. Clients are the mobile app, the web and desktop app, the command-line interface (CLI), and agents that call Paseo tools. The product doc owns the user-facing story: [product.md](../../../../../../docs/product.md).

### What the Server Owns

The daemon owns agent runs, their saved state, and the live updates clients see.

- **Agent lifecycle** — create, prompt, stop, archive, and reopen agents through provider adapters
- **Message delivery** — messages between agents; rules in section [008](008-turn-starts.md)
- **Workspaces** — the project and workspace registries, Git status, and worktrees
- **Persistence** — files and one database under the Paseo home folder
- **Client protocol** — WebSocket sessions, the relay, and the Model Context Protocol (MCP) tool server

### What the Server Is Not

Three jobs sit outside the server.

- Not a ranker of agents — order file rules in section [007](007-thread-queue-files.md)
- Not a model host — providers run the models
- Not a client — it renders no user interface (UI)

## Core Guarantees

Each guarantee names the case it covers.

| Guarantee                      | Description                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| **Saved before acknowledged**  | A queued message is on disk before its sender gets a receipt; a failed save returns an error instead |
| **Thread-queue errors**        | Rules in sections [003](003-thread-queue.md) and [008](008-turn-starts.md)                           |
| **Thread-queue settings file** | Rules in section [007](007-thread-queue-files.md)                                                    |
| **Session Git watches**        | Rules in section [004](004-workspace-git-watch.md)                                                   |
| **Restart continuation**       | Rules in section [005](005-restart.md)                                                               |

Sources, relative to `packages/server/src/server/`: `agent/agent-messages/delivery.ts` (`enqueue` awaits the save before it returns the receipt).

## Success Measures

The server succeeds when agents and tools can trust its files and its gates.

| Measure                                                                                   | Target |
| ----------------------------------------------------------------------------------------- | ------ |
| Lost queued messages across a graceful restart ([005](005-restart.md))                    | 0      |
| Turns blocked by a thread-queue file error ([007](007-thread-queue-files.md))             | 0      |
| Session Git watches for workspaces no client asks for ([004](004-workspace-git-watch.md)) | 0      |

## Version History

The vision is at 0.4.0.

| Version | Date       | Changes                                            |
| ------- | ---------- | -------------------------------------------------- |
| 0.4.0   | 2026-12-17 | Links to owning sections instead of restating them |
| 0.3.0   | 2026-12-17 | Fail-open row: the queue allows a start            |
| 0.2.0   | 2026-12-17 | Narrowed four guarantees to the cases covered      |
| 0.1.0   | 2026-12-17 | First vision                                       |
