# 004. Workspace Git Watch

**Status:** draft

Each client session keeps a watch list: the workspaces whose Git state that session observes. A workspace on a session's list sends live branch and checkout updates to that session. This section covers the session's list; the shared Git service and the daemon's project-root watches have their own lifetimes (see Watch Lifetimes).

**Sources:** `session.ts` (`reconcileWorkspaceGitObservers`, `syncWorkspaceGitObserverForWorkspace`, `refreshWorkspaceGitWatch`, `gitInUseRule`, `wantsEvent`, `emitSubscribedEvent`, `emitWorkspaceUpdateForCwd`, `legacyWantsEvent`), `session/workspace-git-observer/workspace-git-observer-service.ts` (`createWorkspaceGitObserverService`, `refreshObservers`), `session/workspace-git-observer/workspace-git-watch-policy.ts` (`createWorkspaceGitWatchSettingsReader`, `WorkspaceGitWatchCache`), `websocket-server.ts` (`refreshWorkspaceGitWatches`), `agent/agent-storage.ts` (`lastUserMessageAtByWorkspace`), `workspace-git-service.ts` (`removeWorkspaceListener`, `WORKSPACE_GIT_RELEASE_GRACE_MS`), `workspace-reconciliation-service.ts` (`syncProjectRootWatches`), `workspace-directory.ts` (`listObservationTargets`), `session/checkout/checkout-session.ts` (`emitStatusUpdate`). Paths are relative to `packages/server/src/server/`.

## Watch List Inputs

`reconcileWorkspaceGitObservers` builds the list from two inputs, applies the in-use filter when it is on, and drops every session watch not on it.

| Input                       | Turned on by                                                                                                                      | Workspaces it adds                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Workspace subscriptions** | `fetch_workspaces_request` with `subscribe`                                                                                       | Each workspace the session last sent as an upsert on any workspace subscription        |
| **Checkout status demand**  | `session.events.set_subscription.request` naming `checkout_status_update`, or implicitly for a legacy client (`legacyWantsEvent`) | Every active workspace in an active project, except ones whose publication is deferred |

- The session joins both inputs (`reconcileWorkspaceGitObservers`)
- With neither input, the list is empty and the session observes nothing
- The list is rebuilt when a workspace subscription starts or ends, and when an event subscription naming `checkout_status_update` starts or ends
- A single workspace created, changed or imported is added only when a workspace subscription's filter matches it or checkout status demand is on (`syncWorkspaceGitObserverForWorkspace`)
- An archived or removed workspace leaves the list (`removeForWorkspaceId`)

## In-Use Filter

The two inputs set watch demand. An optional filter then keeps only workspaces in use. It is off by default, so with no settings file every workspace in demand is watched.

- **Switch** — `$PASEO_HOME/workspace-git-watch/settings.json` with `{"mode": "in-use"}` turns it on; `"mode": "off"` or no file turns it off. An optional `recentHours` (above 0, at most 8760) sets the prompt window; the default is 24 (`WORKSPACE_GIT_WATCH_DEFAULT_RECENT_HOURS`). A file that does not parse logs a warning and leaves the filter off
- **When it applies** — the server reads the file at start and every 30 seconds (`refreshWorkspaceGitWatches`), then refreshes each session's list. A changed setting takes effect on the next tick, with no restart
- **In use** — a workspace with an agent loaded in the agent manager, a workspace of an agent the session has open (a timeline subscription or the focused agent), or a workspace with a human prompt within `recentHours` (`gitInUseRule`). Background and internal agents' prompts do not count
- **Auto archive** — while the daemon setting `autoArchiveAfterMerge` is on, the filter keeps every workspace, because archival must see a pull request open before it can act on the merge
- **Filtered workspaces stay in demand** — a workspace filtered out gets no session watch of its own. It gets no live updates unless an in-use workspace in the same folder keeps that folder watched; then each Git snapshot for the folder still refreshes the filtered workspace's card (see What a Client Receives). When it comes back into use, or the filter turns off, the next tick attaches it and replays the Git service's last snapshot for its folder
- **Failed prompt lookup** — the filter is never turned on without a prompt index, and turning it off always works (`WorkspaceGitWatchCache.filterSettings`)
- **Measuring it** — each `ws_runtime_metrics` log line lists `workspaceGitWatchPlans` per session: `mode`, `targetCount` (folders in demand), `inUseTargetCount` (folders the filter would keep, also counted while the mode is off) and `reason: "autoArchiveAfterMerge"` when that setting keeps everything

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

| Version | Date       | Changes                                                                 |
| ------- | ---------- | ----------------------------------------------------------------------- |
| 0.4.0   | 2026-12-18 | In-use filter (pull request 17, merged); pending entry removed          |
| 0.3.0   | 2026-12-17 | Fingerprint skip, default grace, both inputs joined                     |
| 0.2.0   | 2026-12-17 | Split session demand from watch lifetimes; named the two delivery gates |
| 0.1.0   | 2026-12-17 | First contract                                                          |
