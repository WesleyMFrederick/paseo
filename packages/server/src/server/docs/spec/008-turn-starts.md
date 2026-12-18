# 008. Turn Starts

**Status:** draft

This section lists every path that starts an agent turn and says whether it asks the thread queue (section [003](003-thread-queue.md)) for a slot. The decision log rows each path writes are in section [009](009-thread-queue-log.md).

**Sources:** `agent/agent-messages/delivery.ts` (`mayStartTurn`, `mayStartBatch`, `markHeld`, `enqueue`, `advance`), `agent/create-agent/create.ts` (`holdInitialPrompt`), `agent/agent-prompt.ts` (`sendPromptToAgent`), `schedule/service.ts`, `agent/thread-queue/index.ts` (`requestTurnStart`, `noteUnaskedStart`, `noteAgentState`). Paths are relative to `packages/server/src/server/`.

## How the List Was Built

The list comes from the call sites of `requestTurnStart` and `noteUnaskedStart`, followed through each helper that wraps them (`mayStartTurn`, `mayStartBatch`, `enqueue`, `sendPromptToAgent`) to the code that starts the turn. The pull request that changes a call site updates this section.

## Where the Message Line Asks

`requestTurnStart` is reached only through `mayStartTurn` in `agent-messages/delivery.ts`, from three places:

1. **First-prompt `enqueue`** — door `first-prompt`, before the message is saved. If the queue allows it, `enqueue` returns and the creator starts the turn; otherwise the prompt is queued
2. **Enqueue-time `markHeld`** — after a queued message with a source is saved, for an idle recipient, through `mayStartBatch` (door `message`). It can run before dispatch, so it can let the agent in (reserving a slot), put it in line, and write `admit`, `wait` or `would-wait` before any turn starts. A refusal here builds the held notice
3. **Dispatch `advance`** — the batch check (`mayStartBatch`, door `message`) when the line delivers to an idle recipient

`mayStartBatch` asks only when every queued message in the batch has a source. A source is set by an agent's message (`agent-message`), a finish notice (`agent-notification`) or a pull-request update (`change-request-update`). A client message with no sending agent, and a queued provider switch, have none.

## Starts That Ask

- **Agent-created first prompt** — an agent creates an agent and its first prompt is plain text with no images and no output schema (`create-agent/create.ts` `holdInitialPrompt`); asks at place 1, and at place 3 if it was queued
- **Queued batch for an idle recipient** — every queued message has a source; asks at place 2 when each message is saved and at place 3 at dispatch

## Starts That Do Not Ask

These starts do not ask; they are noted so the queue can count them when they begin (`noteAgentState`):

| Start                                                                                                                                                                            | Noted as                       | Call site                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------- |
| First turn of an agent whose creation source is not an agent message (USER, schedule, other)                                                                                     | `direct`, door `user`          | `create-agent/create.ts`     |
| Agent-created first prompt with images or an output schema, or no message line                                                                                                   | `ungated`, door `first-prompt` | `create-agent/create.ts`     |
| A prompt sent straight to an existing agent (`sendPromptToAgent`): a client prompt that does not queue, an agent tool prompt with no calling agent, or a restart-recovery resume | `direct`, door `user`          | `agent-prompt.ts`            |
| Batch holding a queued message with no source, to an idle recipient                                                                                                              | `direct`, door `user`          | `agent-messages/delivery.ts` |
| Schedule run                                                                                                                                                                     | `ungated`, door `schedule`     | `schedule/service.ts`        |

A running recipient does not ask: `advance` can steer or interrupt its turn, or release urgent messages into it, without a new slot. A start with no note (for example a turn the provider resumes after a permission prompt) is logged as `ungated` when it begins, with door `permission-resume` after a permission prompt and `unknown` otherwise (`startFor`). An exempt agent's start is logged as `ungated`, door `exempt`. When the daemon has no thread queue, or no settings file parses, or the mode is `off`, the ask returns yes and writes nothing.

## Version History

This section is at 0.2.0.

| Version | Date       | Changes                                                                       |
| ------- | ---------- | ----------------------------------------------------------------------------- |
| 0.2.0   | 2026-12-17 | Three ask sites; callers followed to entry points; restart resume is `direct` |
| 0.1.0   | 2026-12-17 | Split from 003; rebuilt from call sites                                       |
