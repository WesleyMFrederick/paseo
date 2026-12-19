# 004. Workspace Git Watch

**Status:** draft

Each client session keeps a watch list: the workspaces whose Git state that session observes. A workspace on a session's list sends live branch and checkout updates to that session. This section covers the session's list; the shared Git service and the daemon's project-root watches have their own lifetimes (see Watch Lifetimes).

**Sources:** `session.ts` (`workspaceObservation`, `refreshObservationProducers`, `wantsEvent`, `emitSubscribedEvent`, `emitWorkspaceUpdateForCwd`, `legacyWantsEvent`), `session/workspace-git-observer/workspace-observation-coordinator.ts` (`createWorkspaceObservationCoordinator`, `reconcileNow`), `session/workspace-git-observer/active-workspace-policy.ts` (`planWorkspaceObservation`), `session/workspace-git-observer/workspace-git-observer-service.ts` (`createWorkspaceGitObserverService`), `workspace-git-service.ts` (`removeWorkspaceListener`, `WORKSPACE_GIT_RELEASE_GRACE_MS`), `workspace-reconciliation-service.ts` (`syncProjectRootWatches`), `workspace-directory.ts` (`listObservationTargets`), `session/checkout/checkout-session.ts` (`emitStatusUpdate`). Paths are relative to `packages/server/src/server/`.

## Watch List Inputs

`createWorkspaceObservationCoordinator` (`reconcileNow` and debounced reconciliation) plans which workspaces get live Git watches, light open-PR polling, or one-shot refreshes from the session's demand inputs and drops watches no longer selected.

| Input                       | Turned on by                                                                                                                      | Workspaces it feeds into observation planning                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Workspace subscriptions** | `fetch_workspaces_request` with `subscribe`                                                                                       | Each workspace the session last sent as an upsert on any workspace subscription        |
| **Checkout status demand**  | `session.events.set_subscription.request` naming `checkout_status_update`, or implicitly for a legacy client (`legacyWantsEvent`) | Every active workspace in an active project, except ones whose publication is deferred |
| **Active / viewed demand**  | Focused agents, focused terminals, subscribed timelines, running agents, and recent explicit requests                             | Elevated to live Git watches (`planWorkspaceObservation`)                              |

- The observation coordinator joins subscription and checkout demand, then applies `planWorkspaceObservation`: active/viewed/running workspaces receive live watches, open-PR workspaces receive light polling without file watches, and remaining idle workspaces receive bounded one-shot refreshes
- With neither workspace subscription nor checkout status demand, the session observes nothing
- Reconciliation runs when a workspace subscription starts or ends, when an event subscription naming `checkout_status_update` starts or ends (`refreshObservationProducers` + `workspaceObservation.reconcileNow`), and as focus or agent state changes
- An archived or removed workspace leaves the list (`removeForWorkspaceId`)

## Session Watch Rules

The session's observer service owns its watches.

- **Directory workspaces** — a workspace of kind `directory` gets no session watch
- **Shared folders** — workspaces in the same folder share one listener on the Git service; each keeps its own branch state
- **Last one out** — the session's listener for a folder is removed when its last workspace leaves the list

## Watch Lifetimes

Removing a session listener does not always stop the file-system watch behind it.

| Owner                           | Lifetime                                                                                                                                                                                                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session observer                | While the workspace is on the session's list                                                                                                                                                                                                                      |
| Shared Git service (per folder) | While any listener remains. After the last one leaves, a fully set-up watch stays warm for 90 seconds by default (`WORKSPACE_GIT_RELEASE_GRACE_MS`), with forge polling stopped; a watch still recovering, or a folder that changes during the grace, is released |
| Daemon project-root watch       | One non-recursive watch per active project root, for `.git` changes, independent of any client (`syncProjectRootWatches`)                                                                                                                                         |

## What a Client Receives

Each Git snapshot for a folder on a session's list triggers three actions in that session.

| Action          | Who receives it                                                                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout status | `checkout_status_update`; repeat snapshots for a folder are skipped by a fingerprint (see the checkout session). Delivered only to an event subscription naming `checkout_status_update`, or to a legacy client whose implicit demand allows it (`emitSubscribedEvent`) |
| Workspace card  | A workspace update for each active workspace in the folder, only when the session has a workspace subscription, filtered per subscription (`emitWorkspaceUpdateForCwd`)                                                                                                 |
| Branch change   | No client message. The internal `onBranchChanged` callback fires for each workspace whose branch name changed                                                                                                                                                           |

A workspace-card subscription alone does not deliver `checkout_status_update` to a client that uses event subscriptions.

## Version History

This section is at 0.4.0.

| Version | Date       | Changes                                                                                        |
| ------- | ---------- | ---------------------------------------------------------------------------------------------- |
| 0.4.0   | 2026-12-19 | Adopted upstream `WorkspaceObservationCoordinator` / `planWorkspaceObservation`; dropped PR 17 |
| 0.3.0   | 2026-12-17 | Fingerprint skip, default grace, both inputs joined                                            |
| 0.2.0   | 2026-12-17 | Split session demand from watch lifetimes; named the two delivery gates                        |
| 0.1.0   | 2026-12-17 | First contract                                                                                 |
