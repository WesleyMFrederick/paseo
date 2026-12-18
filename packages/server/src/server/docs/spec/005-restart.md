# 005. Restart

**Status:** draft

This section states what survives a daemon restart and what an agent loses when the daemon stops during its turn. The repo doc [agent-lifecycle.md](../../../../../../docs/agent-lifecycle.md) owns the user-facing story of restart recovery; this section adds the order of steps and the per-store outcome.

**Sources:** `bootstrap.ts` (`stop`, `closeAllAgents`, `createRestartRecovery` call, `agentMessages.start` call, obsolete timeline removal), `websocket-server.ts` (`prepareForShutdown`), `agent/agent-manager.ts` (`prepareForShutdown`), `agent/restart-recovery/index.ts` (`prepareStartup`, `captureRunningAgents`, `resumePending`, `resume`), `agent/agent-messages/delivery.ts` (`start`, `restore`, `releaseRestored`, `reconcile`). Paths are relative to `packages/server/src/server/`.

## Graceful Shutdown Order

`stop` runs these steps in this order, among others not listed (the local credential is deleted first; tunnels, plugins, terminals and listeners close after step 8).

1. **Stop idle cleanup** — no agent is closed for idleness after this point
2. **Stop socket ingress** — `websocket-server.ts` `prepareForShutdown` refuses new socket connections and drops incoming socket messages
3. **Close watches** — change-request watches and finish subscriptions close
4. **Close the message line** — queued messages stay saved; the daemon waits up to 5 seconds (`AGENT_CLOSE_TIMEOUT_MS`) for dispatches in flight, then logs and goes on
5. **Freeze agent registration** — `agent/agent-manager.ts` `prepareForShutdown` stops accepting new agent registrations
6. **Capture running agents** — after a storage flush, each eligible record saved as `running` gets `resumeOnStartup` set to the host setting (`captureRunningAgents`)
7. **Close agents** — `closeAllAgents` asks each agent to close with a 5-second timeout; shutdown goes on after a close fails or times out
8. **Flush** — agent shutdown tasks get up to 5 seconds, agent records flush to disk, and the provider runtime shuts down

## What Survives

A restart keeps the stores in this table. In-memory state is lost. Two exceptions to "files are kept": start-up removes the obsolete `agent-timelines/` folder, and a stop with `keepTerminals` leaves terminal processes running for the next daemon to adopt.

| State                                        | After restart                                                                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent records                                | Kept; a record saved as `running` or `initializing` becomes `closed` at start, whatever the recovery setting (`prepareStartup`)                       |
| Queued messages                              | Kept in `agent-queues/`; restored to their recipient at start                                                                                         |
| Messages caught mid-dispatch                 | Settled from the recipient's history: marked started if it shows the message, otherwise handed back to the queue; an unreadable history hands it back |
| Finish subscriptions, change-request watches | Kept in their files                                                                                                                                   |
| Thread queue line, held slots, idle pick     | Lost; the queue rebuilds from new asks (section [003](003-thread-queue.md))                                                                           |
| Session Git watches                          | Lost; rebuilt when clients subscribe again (section [004](004-workspace-git-watch.md))                                                                |

At start, messages for a deleted agent are dropped. Messages for an archived agent are dropped unless they were sent to unarchive it.

## What Starts on Boot

Two things can prompt an agent after a restart. They are separate.

**Restored queued messages, whatever the setting.** At start the message line restores each recipient's saved queue (`start`, `restore`). Once the recipient has no pending resume, the queue is released (`releaseRestored`) and the message line dispatches its unheld messages; section [008](008-turn-starts.md) says when a dispatch asks the thread queue. So with `agents.resumeOnStartup` off, a saved unheld message can still open an agent and start a turn. A recipient whose saved messages are all held stays held.

**Automatic continuation, only with `agents.resumeOnStartup` on (default off).** An agent in the middle of a turn at shutdown loses that turn. With the setting off, nothing continues it; its conversation is intact at the provider. With it on:

- **Who is selected** — `prepareStartup` selects a record only when it is eligible and either has `resumeOnStartup` saved or was saved as `running`
- **Eligible** — not archived, not internal, no owner, and not in an archived workspace
- **Who is continued** — `resumePending` runs after the queues are restored. For each selected agent, `resume` re-reads the record, clears `resumeOnStartup`, re-checks the setting and eligibility, then sends the resume prompt (`agents.resumePrompt`, default `Resume working.`). A failed send is logged
- **Queued messages wait** — a selected agent's restored queue moves only after its resume was sent or abandoned (`waitForResume`)
- **Best effort** — a crash between saving intent and sending the prompt can lose or repeat the resume

## Version History

This section is at 0.3.0.

| Version | Date       | Changes                                                                        |
| ------- | ---------- | ------------------------------------------------------------------------------ |
| 0.3.0   | 2026-12-17 | Untraced claims cut: file survival at step 3, close log, delivery rules        |
| 0.2.0   | 2026-12-17 | Split the two shutdown prepare steps; queued delivery and continuation on boot |
| 0.1.0   | 2026-12-17 | First contract                                                                 |
