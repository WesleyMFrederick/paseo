# 008. Turn Starts

**Status:** draft

This section says where an agent turn asks the thread queue (section [003](003-thread-queue.md)) for a slot, and what happens to a start that does not ask. The decision log rows are in section [009](009-thread-queue-log.md); `agent/thread-queue/index.test.ts` pins the row-level behavior and is the authority where this section and a test differ.

**Sources:** `agent/agent-messages/delivery.ts` (`mayStartTurn`, `mayStartBatch`, `markHeld`, `enqueue`, `advance`), `agent/thread-queue/index.ts` (`requestTurnStart`, `noteUnaskedStart`, `startFor`). Paths are relative to `packages/server/src/server/`.

## The One Ask

`requestTurnStart` has one caller, `mayStartTurn` in `agent-messages/delivery.ts`. Every turn start that does not pass through `mayStartTurn` bypasses the ask. `mayStartTurn` is reached from three places:

1. **First-prompt `enqueue`** — an agent-created first prompt asks with door `first-prompt` before the message is saved. If the queue allows it, the creator attempts the start; otherwise the prompt is queued and follows the line from then on
2. **Enqueue-time `markHeld`** — after a message is queued for a recipient that is not running, through `mayStartBatch` (door `message`). This ask can let the agent in or put it in line, and write a decision row (events in [009](009-thread-queue-log.md)), before the caller attempts the start. A refusal here can build the held notice
3. **Dispatch `advance`** — through `mayStartBatch` (door `message`) when the line delivers to a recipient that is not running

Whether `mayStartBatch` asks depends on the messages in the recipient's line: read `mayStartBatch` for the rule. Which creations reach place 1 depends on the prompt: read `holdInitialPrompt` in `create-agent/create.ts`.

A running recipient does not ask: `advance` can steer or interrupt its turn without a new slot. An error thrown by the queue allows the turn to start. With no thread queue, no valid settings file, or mode `off`, the ask returns yes and writes no admission-decision row.

## Starts That Bypass the Ask

Every other start bypasses the ask: for example a USER prompt to an existing agent, a schedule run, or a resume after a restart. A start that bypasses the ask may or may not leave a note. Callers of `noteUnaskedStart` can leave one; read it and its callers for when. When a start row is written, `startFor` gives its event and door; read `startFor` for the note and the fallbacks. The working count comes from `workingAgents()`.

## Version History

This section is at 0.5.0.

| Version | Date       | Changes                                                                                                |
| ------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| 0.5.0   | 2026-12-17 | Queue allows a start; the caller attempts it                                                           |
| 0.4.0   | 2026-12-17 | Note and fallback detail cut; read `noteUnaskedStart` and `startFor`                                   |
| 0.3.0   | 2026-12-17 | Per-start table cut; one ask, every other start bypasses it; notes point at `noteUnaskedStart` callers |
| 0.2.0   | 2026-12-17 | Three ask sites; callers followed to entry points; restart resume is `direct`                          |
| 0.1.0   | 2026-12-17 | Split from 003; rebuilt from call sites                                                                |
