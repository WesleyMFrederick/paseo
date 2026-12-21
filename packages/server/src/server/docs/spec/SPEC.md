# Paseo Server Living Specification

**Version:** 0.9.0
**Date:** 2026-12-19
**Status:** Draft

The server package is the Paseo daemon: it runs agents, stores their state under the Paseo home folder, and streams updates to clients over WebSocket. This spec states what the package guarantees on the fork's `dev` branch. It gives full contracts for the parts this fork adds or changes most, and a map for the rest.

---

## Constitution

This specification is the canonical contract for `packages/server` in the fork `WesleyMFrederick/paseo`. It serves:

1. **Agents that change the server** — read the section for the area before you edit it
2. **Reviewers** — check a change against the section it touches
3. **Outside tools** — read the file contracts before you read or write a file in the Paseo home folder

### Spec Governance

Five rules keep the spec canonical and current.

| Rule          | Description                                                                    |
| ------------- | ------------------------------------------------------------------------------ |
| **Canonical** | When code and spec disagree, the pull request that finds it fixes one of them  |
| **Living**    | A change to a stated behavior updates its section in the same pull request     |
| **Cited**     | Each section names the source files that hold its behavior                     |
| **Scoped**    | Map entries promise no contract; a full contract needs its own section         |
| **Versioned** | Each change adds a change log row; a removed guarantee bumps the major version |

The repo `docs/` folder owns system-wide facts. This spec links to it and never restates it.

### Spec Sections

Lists in 003 and 007 to 009 are complete; lists in 002 and 006 are known callers or areas only. `agent/thread-queue/index.test.ts` is the authority for row-level queue behavior.

| #   | Section                                              | Status | Description                                                   |
| --- | ---------------------------------------------------- | :----: | ------------------------------------------------------------- |
| 001 | [Vision](001-vision.md)                              | draft  | What the server is, what it is not, its core guarantees       |
| 002 | [Architecture](002-architecture.md)                  | draft  | Map of the known areas of `packages/server/src`               |
| 003 | [Thread Queue](003-thread-queue.md)                  | draft  | Working cap, idle cap, modes, turn admission                  |
| 004 | [Workspace Git Watch](004-workspace-git-watch.md)    | draft  | Which workspaces get a Git watch and what clients receive     |
| 005 | [Restart](005-restart.md)                            | draft  | What survives a daemon restart and what a working agent loses |
| 006 | [Home Files](006-home-files.md)                      | draft  | Files in the Paseo home folder that other tools read or write |
| 007 | [Thread Queue Files](007-thread-queue-files.md)      | draft  | Thread-queue settings, order and state files                  |
| 008 | [Turn Starts](008-turn-starts.md)                    | draft  | Where a turn asks the queue and what bypasses the ask         |
| 009 | [Thread Queue Decision Log](009-thread-queue-log.md) | draft  | Decision log rows per event and ask reason                    |
| —   | ADRs                                                 |  N/A   | No decisions recorded yet for this spec                       |
| —   | Testing                                              |  N/A   | Repo testing doc owns test rules                              |

---

## Pending Changes

None. Fork pull request 17 was superseded by upstream's `WorkspaceObservationCoordinator` (upstream PRs #13677, #13704, #13746, #13763) and removed in W2233.

---

## Change Log

The spec stands at 0.9.0 with nine sections.

| Version | Date       | Changes                                                                 |
| ------- | ---------- | ----------------------------------------------------------------------- |
| 0.9.0   | 2026-12-19 | Updated section 004 for upstream observation coordinator; cleared PR 17 |
| 0.8.0   | 2026-12-17 | Vision links                                                            |
| 0.7.0   | 2026-12-17 | Start verbs                                                             |
| 0.6.0   | 2026-12-17 | Log writers named                                                       |
| 0.5.0   | 2026-12-17 | Row-level tables cut                                                    |
| 0.4.0   | 2026-12-17 | 009 split                                                               |
| 0.3.0   | 2026-12-17 | Lists rebuilt; 008 split                                                |
| 0.2.0   | 2026-12-17 | Claims narrowed; 007 split                                              |
| 0.1.0   | 2026-12-17 | First spec, fork `dev` `92d4e1227`                                      |
