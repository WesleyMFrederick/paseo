# Phone speed on daemon 0.18.2: findings (2026-12-02)

Source: live daemon log `~/.paseo/daemon.log` (epoch-ms `time`, filter `daemonVersion`), probes in `/tmp/phone-speed/`.
"Shown" = read in logs or measured. "Inferred" = reasoning, not observed.

## The return path (CoS correction: the 15:01Z ask closed server-side)

Shown, relay connection `conn_8e2accff…` (the phone):

| UTC                      | Event                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- |
| 14:59:47                 | timeline reply finishes after 46.5 s                                                    |
| 15:00:36–15:00:40        | phone opens a second relay connection; it drops after 4 s                               |
| 15:00:55                 | `Error handling message: A1 is already done` (a repeat click; the first one had worked) |
| 15:01:03, 15:02:10       | `plugin.rpc.invoke` replies finish after 8.1 s and 10.9 s                               |
| 15:02:31                 | `write EPIPE` on the relay socket; **951** queued frames fail `Transport closed`        |
| 14:58:22 (earlier cycle) | same pattern, **451** queued frames dropped                                             |

- Every reply and push to one relay socket goes through one FIFO: `ChunkedTransport.send` → `sendBoundedPhysicalFrameAndWait` → `ws.send` callback. Relay sockets do not set `supportsConcurrentWrites`, so each frame waits for the previous write callback.
- Relay frame budget is ~32 MB, so a 1.5 MB timeline reply is one frame. Nothing smaller (pong, ask reply) can pass it.
- `ws_slow_request.durationMs` includes the awaited send (`session.ts:9316`), so 26–47 s timeline replies on relay are mostly queue + uplink time. Event-loop p99 stayed 14–54 ms in the same windows (`ws_runtime_metrics`), so the daemon thread was not the bottleneck.
- Inferred: the ask reply sat behind queued frames on a socket the phone had already given up on, then died with the 951.

## What fills the pipe

Shown, `/tmp/phone-speed/whole.mjs`, live daemon, 75 agents, tail limit 40:

|                      | wholeTurns true (app default) | wholeTurns false |
| -------------------- | ----------------------------- | ---------------- |
| total bytes          | 14.98 MB                      | 5.83 MB          |
| top agent `173244be` | 1.54 MB, 364 rows             | 84 KB, 40 rows   |
| `10392b7b`           | 1.03 MB, 156 rows             | 165 KB, 40 rows  |
| `7d5f2c02`           | 763 KB, 253 rows              | 182 KB, 40 rows  |

- The app always sends `wholeTurns: true` (`packages/app/src/timeline/timeline-sync-plan.ts:46-99`).
- `docs/timeline-sync.md:111` says: "There is no per-turn cap: a large run can exceed the target."
- Inferred, why new in 0.18.2: 0.17.5 served pages from an in-memory store seeded empty from disk, so whole-turn expansion only covered rows since load. 0.18.2 reads SQLite and expands over the full stored turn (`sqlite-backend.ts` `wholeTurnWindowStart`).

## Separate, not the phone cause

- Direct (desktop) `plugin.rpc.invoke` also takes 4–12 s about once a minute: plugin work, not transport.
- Daemon heap ~0.9–1.3 GB with RSS swinging 250 MB–1.2 GB under machine memory pressure.

## Fix and results (branch `feat/phone-speed-timeline-loads`)

Design compared with the codebase-design skill (depth, locality, seam):

- **A, row cap on whole-turn pages (shipped).** For client fetches, completing a turn adds at most one page limit of rows at each edge; a longer turn is cut at the plain page edge. Lives inside the timeline module (`fetch-page.ts`, both backends); one flag set at the client boundary (`session.ts`), so the provider-switch handoff still reads whole turns. An older page can repeat up to one limit of rows the client already holds.
- **B, relay chunk size (shipped).** Relay sockets now chunk at 512 KiB, the size direct sockets got upstream in #10651. The phone already negotiates `binaryChunkingV1`, and each chunk counts as liveness progress, so a long reply no longer looks like a dead link. Server-only.
- **C, priority lane for small replies (not shipped).** A pong or ask reply cannot pass in between chunks of one message: the receiver rejects any non-chunk frame mid-assembly (`packages/protocol/src/chunked-transport.ts`). Interleaving needs a new chunking capability and a new phone build. After A+B the send queue is still first-in-first-out: a small reply still waits behind everything queued before it, but each timeline page is now ≤ ~335 KB and the link no longer looks dead while it drains [inferred, not measured on the phone].

Bars set before the runs, and results (shown):

| Hypothesis                                                                             | Bar                                                       | Result                                                                                                     |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A, live-data snapshot, tail limit 40, 80 agents (`/tmp/phone-speed/measure-bound.mts`) | top agent ≤ 400 KB, total ≤ 9 MB                          | top agent `173244be` 1.54 MB/364 rows → 81 KB/40 rows; largest page 335 KB; total 15.36 MB → 7.57 MB. Pass |
| B, relay e2e test, 8 × 128 KiB rows                                                    | largest wire message ≤ 1 MiB, ping succeeds, no reconnect | new code: pass; old code: fails with one 1,403,928-byte message                                            |

Tests: `sqlite-backend.test.ts` 15/15 (memory and SQLite backends match, bounded and unbounded); relay e2e test above, run once on old and new code.
