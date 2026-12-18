# 008. Turn Starts

**Status:** draft

This section lists every path that starts an agent turn and says whether it asks the thread queue (section [003](003-thread-queue.md)) for a slot. The decision log rows each path writes are in section [007](007-thread-queue-files.md).

**Sources:** `agent/agent-messages/delivery.ts` (`mayStartTurn`, `mayStartBatch`, `advance`), `agent/create-agent/create.ts` (`holdInitialPrompt`), `agent/agent-prompt.ts`, `schedule/service.ts`, `agent/thread-queue/index.ts` (`requestTurnStart`, `noteUnaskedStart`, `noteAgentState`). Paths are relative to `packages/server/src/server/`.

## How the List Was Built

The list comes from the call sites, not from reading the flow. `requestTurnStart` is reached only through `mayStartTurn`, which has 2 start paths (first-prompt enqueue and batch dispatch). `noteUnaskedStart` has 5 non-test call sites. Each call site is one row below.

## Starts That Ask

- **Agent-created first prompt** — an agent creates an agent and its first prompt is plain text with no images and no output schema; it goes through the message line with door `first-prompt` (`create-agent/create.ts` `holdInitialPrompt`)
- **Queued batch for an idle recipient** — door `message`, only when every queued message in the batch has an agent source (`mayStartBatch`)

## Starts That Do Not Ask

These starts do not ask; they are noted so the queue can count them when they begin (`noteAgentState`):

| Start                                                                                        | Noted as                       | Call site                    |
| -------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------- |
| First turn of an agent whose creation source is not an agent message (USER, schedule, other) | `direct`, door `user`          | `create-agent/create.ts`     |
| Agent-created first prompt with images or an output schema, or no message line               | `ungated`, door `first-prompt` | `create-agent/create.ts`     |
| USER prompt to an existing agent                                                             | `direct`, door `user`          | `agent-prompt.ts`            |
| Batch holding a queued message with no agent source, to an idle recipient                    | `direct`, door `user`          | `agent-messages/delivery.ts` |
| Schedule run                                                                                 | `ungated`, door `schedule`     | `schedule/service.ts`        |

A running recipient does not ask: `advance` can steer or interrupt its turn, or release urgent messages into it, without a new slot. A start that reaches no call site above (for example a restart resume) carries no note and is logged as `ungated` when it begins, with door `permission-resume` after a permission prompt and `unknown` otherwise (`startFor`). An exempt agent's start is logged as `ungated`, door `exempt`. When the daemon has no thread queue, nothing asks.

## Version History

This section is at 0.1.0.

| Version | Date       | Changes                                 |
| ------- | ---------- | --------------------------------------- |
| 0.1.0   | 2026-12-17 | Split from 003; rebuilt from call sites |
