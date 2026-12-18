# 004. Workspace Git Watch

**Status:** draft

Each client session keeps a watch list: the workspaces whose Git state the daemon watches for that client. A watched workspace sends live branch and checkout updates. A workspace off every list costs no Git watch.

**Sources:** `session.ts` (`reconcileWorkspaceGitObservers`, `syncWorkspaceGitObserverForWorkspace`), `session/workspace-git-observer/workspace-git-observer-service.ts` (`createWorkspaceGitObserverService`), `workspace-directory.ts` (`listObservationTargets`), `session/checkout/checkout-session.ts` (`emitStatusUpdate`). Paths are relative to `packages/server/src/server/`.

## Watch List Inputs

`reconcileWorkspaceGitObservers` builds the list from two inputs and drops every watch not on it.

| Input                       | Turned on by                                                              | Workspaces it adds                                                                     |
| --------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Workspace subscriptions** | `fetch_workspaces_request` with `subscribe`                               | Each workspace the session last sent as an upsert on any workspace subscription        |
| **Checkout status events**  | `session.events.set_subscription.request` naming `checkout_status_update` | Every active workspace in an active project, except ones whose publication is deferred |

- With checkout status events on, the second input covers every active workspace, so the first input adds nothing new
- With neither input on, the list is empty and the session watches nothing
- The list is rebuilt when either kind of subscription starts or ends
- A single workspace created, changed or imported is added only when a subscription's filter matches it or checkout status events are on (`syncWorkspaceGitObserverForWorkspace`)
- An archived or removed workspace leaves the list (`removeForWorkspaceId`)

## Watch Rules

The observer service owns the watches.

- **Directory workspaces** — a workspace of kind `directory` gets no watch
- **Shared folders** — workspaces in the same folder share one file-system watch; each keeps its own branch state
- **Last one out** — the folder watch closes when its last workspace leaves

## What a Client Receives

Each Git snapshot for a watched folder sends three things.

| Output          | Message                         | Rule                                                                                    |
| --------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| Checkout status | `checkout_status_update`        | Status and pull request status; skipped when equal to the last one sent for that folder |
| Workspace card  | Workspace update for the folder | Refreshes the card for subscribed clients                                               |
| Branch change   | `onBranchChanged` callback      | Fires once per workspace when its branch name changes                                   |

## Pending Changes

Pull request 17 changes this section's inputs and is not merged. See [Pending Changes](SPEC.md#Pending%20Changes).

## Version History

This section is at 0.1.0.

| Version | Date       | Changes        |
| ------- | ---------- | -------------- |
| 0.1.0   | 2026-12-17 | First contract |
