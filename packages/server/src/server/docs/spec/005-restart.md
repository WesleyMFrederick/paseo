# 005. Restart

**Status:** draft

This section states what survives a daemon restart and what an agent loses when the daemon stops during its turn. The repo doc [agent-lifecycle.md](../../../../../../docs/agent-lifecycle.md) owns the user-facing story of restart recovery; this section adds the order of steps and the per-store outcome.

**Sources:** `bootstrap.ts` (shutdown sequence, `createRestartRecovery` call), `agent/restart-recovery/index.ts` (`createRestartRecovery`), `agent/agent-messages/delivery.ts` (`start`, `restore`, `reconcile`). Paths are relative to `packages/server/src/server/`.

## Graceful Shutdown Order

The daemon stops in this order. Each step names what it keeps.

1. **Stop idle cleanup** — no agent is closed for idleness during shutdown
2. **Freeze ingress** — `wsServer.prepareForShutdown` stops new messages and registrations
3. **Close watches** — change-request watches and finish subscriptions close; their files stay
4. **Close the message line** — queued messages stay saved; a dispatch already in flight gets up to 5 seconds (`AGENT_CLOSE_TIMEOUT_MS`)
5. **Capture running agents** — each eligible running agent gets `resumeOnStartup` set to the host setting (`captureRunningAgents`)
6. **Close agents** — `closeAllAgents` ends each provider runtime, which ends any turn in progress
7. **Flush** — agent records flush to disk; the provider runtime shuts down

## What Survives

A restart keeps every file store and loses all in-memory state.

| State                                        | After restart                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Agent records                                | Kept; a record saved as `running` or `initializing` becomes `closed` (`prepareStartup`)            |
| Queued messages                              | Kept in `agent-queues/`; restored to their recipient at start                                      |
| Messages caught mid-dispatch                 | Settled from the recipient's history: marked started if it shows the message, otherwise sent again |
| Finish subscriptions, change-request watches | Kept in their files                                                                                |
| Thread queue line, held slots, idle pick     | Lost; the queue rebuilds from new asks (section [003](003-thread-queue.md))                        |
| Git watches                                  | Lost; rebuilt when clients subscribe again (section [004](004-workspace-git-watch.md))             |

Messages for a deleted agent are dropped at start. Messages for an archived agent are dropped unless they were sent to unarchive it.

## What a Working Agent Loses

An agent in the middle of a turn loses that turn. What happens next depends on the host setting `agents.resumeOnStartup` (default off).

| Setting | Result                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------- |
| **Off** | The agent stays closed. Its conversation is intact at the provider. Nothing prompts it                        |
| **On**  | At start the daemon reopens it and sends the resume prompt (`agents.resumePrompt`, default `Resume working.`) |

- **Eligible agents** — not archived, not internal, no owner, and not in an archived workspace
- **Queued messages wait** — a resuming agent's restored queue moves only after its resume settles (`waitForResume`)
- **Best effort** — a crash between saving intent and sending the prompt can lose or repeat the resume

## Version History

This section is at 0.1.0.

| Version | Date       | Changes        |
| ------- | ---------- | -------------- |
| 0.1.0   | 2026-12-17 | First contract |
