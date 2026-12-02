# Agent notice wake loop: baseline, design and replay

Work item: W1132 (cc-workflows-plugin work queue). Date: 2026-12-02.

## Problem

Two agents that each sent the other a prompt with `notifyOnFinish: true` hold finish subscriptions on each other. When one ends a turn with pending work (its pending work is the other agent's queued notice, or "agents it is waiting on"), the finish-subscriptions module sends an _interim_ `finished` notice ("It still has ... You will be notified again"). That notice starts the other agent's turn. The other agent replies "nothing new", ends its turn with pending work, and its own interim notice starts the first agent again. Nothing new is said, and each round costs a full model turn on both sides.

## Baseline (agent session logs, 7 days since 2026-11-25T17:00Z)

Source: omp session files of 320 agents, 7,484 turns. A turn is triggered by the prompt that started it; "notice-only" means its prompt carried only `agent-notification` finish notices.

Chain definition: for one pair of agents A and B, a run of notice-only turns on both sides where each turn's notice came from the other agent, no USER message in between, gaps of at most 15 minutes, at least 2 turns on each side.

| Start (UTC)         |  Turns | Notes                                                                                   |
| ------------------- | -----: | --------------------------------------------------------------------------------------- |
| 2026-11-29 07:08    |      4 |                                                                                         |
| 2026-11-29 23:16    |      4 |                                                                                         |
| 2026-12-01 23:32    |      4 |                                                                                         |
| 2026-12-02 07:15    |     13 |                                                                                         |
| 2026-12-02 16:04    |      8 | Case 2: 583ca798 and abd18fa5, "Still holding with no edits"; ended by pausing abd18fa5 |
| 2026-12-02 17:01    |     16 | Case 1: planner 2d3e5be4 and CoS 753b6b96, about 8 rounds                               |
| **Total: 6 chains** | **49** | 108 model calls, 12.0M tokens (11.8M cache reads), about $6.47, 25.5 minutes wall time  |

All notices delivered in the window: 989, of which 185 were interim notices.

## Design

Constraint from the work item: deterministic code, no model call; a real completion report must still arrive once.

Designs compared (following the codebase-design skill and its DESIGN-IT-TWICE step, cc-workflows-plugin `.agents/skills/codebase-design/`):

1. **Echo suppression (chosen).** Do not send an interim notice from child C to caller P when C's current turn was started by a prompt carrying only P's own `finished` notices, and no other input entered that turn. Final notices (settled, error, closed, permission, follow limit) are never suppressed. No protocol or store change.
2. **One interim notice per subscription** until the caller sends a real message. Rejected: drops legitimate interim reports from a long-running child whose turns are started by other agents or by its own work.
3. **Drop the subscription after one delivery.** Rejected: the caller loses the final report, which the work item requires.

Seam: the delivery module announces each prompt's sources just before the provider gets it (`onDispatching`); each finish watch keeps the echo state of the child's current turn in its report tracker, and the observation stream snapshots it at the turn end (`echoOfCaller`), the same way it already snapshots `reportedToCaller`. The state is in memory; after a daemon restart one extra round can happen.

Review history: a first version marked the echo when the notice's dispatch promise resolved and cleared it on `onEnqueued`. Review failed it: a batched prompt with other content still counted as an echo; direct prompts never fire `onEnqueued`; and a dispatch acknowledgment that trails the turn end moved the mark onto the next, real turn. The second version (this branch) ties the echo to the turn through the child's own stream.

**Review round 2: FAIL (open).** The pending echo expectation is matched to "the next `turn_started` the watch sees", not to the turn the notice started. Reproduced losses of a real interim report: (1) an earlier turn's stream events delayed behind an async timeline read consume the expectation; an autonomous turn that starts before a failing notice dispatch consumes it; (2) a watch whose observation opens after the notice-started turn began keeps the expectation and suppresses the next autonomous turn; (3) `following.decide` records `turn_completed` a second time and can clear a newer turn's echo (safe direction: extra notice); (4) an async `onDispatching` listener that rejects escapes `onError` as an unhandled rejection. Fix direction: carry the admitted turn's identity from dispatch (the provider's foreground turn id) into the echo mark and match it at `turn_started`/`turn_completed`; observe listener promises.

**Round 3: echo by turn id.** The provider's foreground turn id now travels from the turn start through the dispatch result to the `onDispatching` listener (`disposition` settles with `{ disposition, turnId? }`; the queued path names the turn once its start resolved). Each notice dispatch takes a ticket in the report tracker; the ticket resolves to that turn id, or is dropped when the prompt steered, ran out of band, failed, or has no id. A turn is an echo only when the id on its own `turn_started` matches a resolved ticket that no other input cancelled; the id and the start may arrive in either order. `turn_completed` with an id ends only that turn's echo state (an id-less or repeated completion changes nothing), and a resolved id whose start was never observed is discarded at its completion. A missing id means no echo, so every uncertain case sends the extra notice. Listener promises that reject are reported through `onError`. With no dispatching listeners the delivery path calls the provider directly, so it adds no extra async steps.

**Round 4: permission checkpoints and direct starts.** A permission request or its answer on the child's stream cancels the running turn's echo and every pending echo ticket, so a notice-started turn that asked a question still sends its later interim report; and a direct prompt's `onDispatching` disposition now settles only after `sent.started` (rejects on a refused start, carries the id read after the start), while `sendDirect` still returns at once.

Known limit: a message that waits in the queue while the echo turn runs does not cancel the skip; the echo turn never saw it, and the later turn that does reports on its own.

## Replay

Rule replayed on the 7-day logs: an interim notice from C to P is dropped when C's turn was triggered only by P's finish notice.

- Chains: all 6 broken after their first round. Turns cut: 41 of 49 (per chain 3, 3, 3, 12, 6, 14); model calls cut: 94 of 108; tokens cut 10.7M; about $5.52.
- Final notices dropped: 0.
- Outside the chains the rule would have dropped 12 more interim notices. The recipient's reply to each was read: all 12 were "nothing new" or "still waiting". No real report lost.

Falsify-by (set before the replay): any dropped notice whose recipient reply acted on new facts, or any dropped final notice. Result: none.
