import { resolve } from "node:path";
import type pino from "pino";
import { PASEO_CONFIG_FILE_NAME } from "../../../utils/paseo-config-file.js";
import { workspaceFileObserver, type FileObserver } from "../../file-explorer/observer.js";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "../../workspace-git-service.js";

type WatchCandidate = Pick<
  WorkspaceDescriptorPayload,
  "id" | "workspaceDirectory" | "workspaceKind"
>;
type InUse = (id: string) => boolean;
type WatchTargets = Map<string, Set<string>>;

/** Later active records supersede subscription snapshots, even when no longer Git workspaces. */
export function selectWorkspaceGitTargets<T extends WatchCandidate>(
  workspaces: Iterable<T> | Map<string, T>,
) {
  const byId = workspaces instanceof Map ? workspaces : new Map<string, T>();
  if (!(workspaces instanceof Map)) {
    for (const workspace of workspaces) byId.set(workspace.id, workspace);
  }
  const targets: WatchTargets = new Map();
  for (const workspace of byId.values()) {
    if (workspace.workspaceKind === "directory") continue;
    const cwd = resolve(workspace.workspaceDirectory);
    const ids = targets.get(cwd);
    if (ids) ids.add(workspace.id);
    else targets.set(cwd, new Set([workspace.id]));
  }
  return { byId, targets };
}

// Empty groups still represent demand. They need a catch-up if they become active.
function retainInUse(targets: WatchTargets, inUse: InUse): number {
  let kept = 0;
  for (const ids of targets.values()) {
    for (const id of ids) {
      if (!inUse(id)) ids.delete(id);
    }
    if (ids.size) kept++;
  }
  return kept;
}

interface WorkspaceGitWatchState {
  cwd: string;
  lastBranchName: string | null;
}

export interface WorkspaceGitObserverMetrics {
  watchedDirectoryCount: number;
  workspaceRecordCount: number;
  subscriptionCount: number;
}

/**
 * Observes a workspace's git state on disk (via WorkspaceGitService) and drives the
 * live update fan-out: branch-change notifications, workspace-card refreshes, and
 * checkout status updates. It owns the per-cwd watch targets and the WorkspaceGitService
 * subscription handles. Filesystem subscriptions are keyed by cwd while descriptor and
 * branch state remain keyed by workspace id, so same-directory workspace records share one
 * watch without sharing identity or teardown lifetime.
 *
 * Branch changes reach `onBranchChanged` from two paths that share `lastBranchName`: the
 * on-disk snapshot listener (handleBranchSnapshot) and the workspace-emit loop's Git runtime
 * projection (recordDescriptorState). Both stay inside this module so the shared state is coherent.
 *
 * Every workspace, Git or not, also watches its paseo.json and refreshes its workspace cards on
 * change, so the Scripts menu follows edits made outside Paseo.
 */
export interface WorkspaceGitObserverService {
  syncObservers(workspaces: Iterable<WorkspaceDescriptorPayload>, inUse?: InUse): void;
  reconcileObservers(workspaces: Iterable<WatchCandidate>, inUse?: InUse): void;
  refreshObservers(
    mode: "off" | "in-use",
    inUse: InUse | null,
  ): {
    targetCount: number;
    inUseTargetCount: number | null;
  };
  recordDescriptorState(workspaceId: string, workspace: WorkspaceDescriptorPayload | null): void;
  handleBranchSnapshot(cwd: string, branchName: string | null): void;
  getMetrics(): WorkspaceGitObserverMetrics;
  removeForWorkspaceId(workspaceId: string): void;
  dispose(): void;
}

export function createWorkspaceGitObserverService(deps: {
  workspaceGitService: Pick<WorkspaceGitService, "registerWorkspace" | "peekSnapshot">;
  emitWorkspaceUpdateForCwd: (cwd: string) => Promise<void>;
  emitStatusUpdate: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => void;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  configObserver?: Pick<FileObserver, "subscribe">;
  logger: pino.Logger;
}): WorkspaceGitObserverService {
  const {
    workspaceGitService,
    emitWorkspaceUpdateForCwd,
    emitStatusUpdate,
    onBranchChanged,
    configObserver = workspaceFileObserver,
    logger,
  } = deps;

  // Keep demand separate from active watches so a timer can restore filtered workspaces.
  let demand = new Map<string, WatchCandidate>();
  let filtered = false;
  const watchTargets: WatchTargets = new Map();
  const workspaceStates = new Map<string, WorkspaceGitWatchState>();
  const subscriptions = new Map<string, () => void>();
  const configWatches = new Map<string, { workspaceIds: Set<string>; release: () => void }>();
  const configCwds = new Map<string, string>();

  function observeConfig(cwd: string, workspaceId: string): void {
    const currentCwd = configCwds.get(workspaceId);
    if (currentCwd === cwd) return;
    if (currentCwd !== undefined) unobserveConfig(workspaceId);
    configCwds.set(workspaceId, cwd);
    const existing = configWatches.get(cwd);
    if (existing) {
      existing.workspaceIds.add(workspaceId);
      return;
    }

    let unsubscribe: (() => void) | null = null;
    let released = false;
    configWatches.set(cwd, {
      workspaceIds: new Set([workspaceId]),
      release: () => {
        released = true;
        unsubscribe?.();
      },
    });
    const refresh = () => {
      void emitWorkspaceUpdateForCwd(cwd).catch((error) => {
        logger.warn({ err: error, cwd }, "Failed to emit workspace update after paseo.json change");
      });
    };
    void (async () => {
      try {
        const subscription = await configObserver.subscribe(
          { cwd, path: PASEO_CONFIG_FILE_NAME },
          refresh,
        );
        if (released) {
          subscription.unsubscribe();
          return;
        }
        unsubscribe = subscription.unsubscribe;
        // Catch an edit made between the client's snapshot and the watch starting.
        // shortcut: a removal in that window stays stale until the next edit; drop the check if that matters.
        if (subscription.initial.status !== "missing") refresh();
      } catch (error) {
        logger.warn({ err: error, cwd }, "Failed to observe paseo.json");
      }
    })();
  }

  function unobserveConfig(workspaceId: string): void {
    const cwd = configCwds.get(workspaceId);
    if (cwd === undefined) return;
    configCwds.delete(workspaceId);
    const watch = configWatches.get(cwd);
    watch?.workspaceIds.delete(workspaceId);
    if (watch?.workspaceIds.size === 0) {
      configWatches.delete(cwd);
      watch.release();
    }
  }

  function rememberDescriptorState(
    workspaceId: string,
    workspace: WorkspaceDescriptorPayload | null,
  ): void {
    const state = workspaceStates.get(workspaceId);
    if (!state) {
      return;
    }
    const currentBranch = workspace?.gitRuntime?.currentBranch;
    if (currentBranch !== undefined) {
      state.lastBranchName = currentBranch;
    }
  }

  function detach(workspaceId: string): void {
    const state = workspaceStates.get(workspaceId);
    if (!state) {
      return;
    }
    workspaceStates.delete(workspaceId);
    const target = watchTargets.get(state.cwd);
    target?.delete(workspaceId);
    if (target?.size === 0) {
      watchTargets.delete(state.cwd);
      subscriptions.get(state.cwd)?.();
      subscriptions.delete(state.cwd);
    }
  }

  function removeForWorkspaceId(workspaceId: string): void {
    demand.delete(workspaceId);
    unobserveConfig(workspaceId);
    detach(workspaceId);
  }

  // paseo.json watching covers every workspace, Git or not, and ignores the in-use filter.
  function observeConfigs(byId: Map<string, WatchCandidate>, replace: boolean): void {
    if (replace) {
      for (const workspaceId of configCwds.keys()) {
        if (!byId.has(workspaceId)) unobserveConfig(workspaceId);
      }
    }
    for (const workspace of byId.values()) {
      observeConfig(resolve(workspace.workspaceDirectory), workspace.id);
    }
  }

  function handleBranchSnapshot(cwd: string, branchName: string | null): void {
    const target = watchTargets.get(cwd);
    if (!target) {
      return;
    }

    for (const workspaceId of target) {
      const state = workspaceStates.get(workspaceId);
      if (!state) {
        continue;
      }
      const previousBranchName = state.lastBranchName;
      if (branchName === previousBranchName) {
        continue;
      }
      state.lastBranchName = branchName;
      onBranchChanged?.(workspaceId, previousBranchName, branchName);
    }
  }

  function attach(cwd: string, ids: Set<string>, priorDemand: WatchTargets | null): void {
    if (!ids.size) return;
    const target = watchTargets.get(cwd) ?? new Set<string>();
    watchTargets.set(cwd, target);
    for (const id of ids) {
      target.add(id);
      if (!workspaceStates.has(id)) workspaceStates.set(id, { cwd, lastBranchName: null });
    }
    if (subscriptions.has(cwd)) return;

    const listener = (snapshot: WorkspaceGitRuntimeSnapshot) => {
      handleBranchSnapshot(cwd, snapshot.git.currentBranch ?? null);
      void emitWorkspaceUpdateForCwd(cwd).catch((err) => {
        logger.warn({ err, cwd }, "Failed to emit workspace update after git branch snapshot");
      });
      emitStatusUpdate(cwd, snapshot);
    };
    try {
      const subscription = workspaceGitService.registerWorkspace({ cwd }, listener);
      subscriptions.set(cwd, subscription.unsubscribe);
    } catch (error) {
      for (const id of ids) detach(id);
      throw error;
    }
    // With filtering off, demand already has subscriptions except on retry after registerWorkspace threw, when replay is correct.
    if (priorDemand?.has(cwd)) {
      const snapshot = workspaceGitService.peekSnapshot(cwd);
      if (snapshot) listener(snapshot);
    }
  }

  function apply(targets: WatchTargets, priorDemand: WatchTargets): void {
    for (const [id, state] of workspaceStates) {
      if (targets.get(state.cwd)?.has(id)) continue;
      if (targets.get(state.cwd)?.size) {
        // The directory is still wanted, even if all of its workspace identities changed.
        workspaceStates.delete(id);
        watchTargets.get(state.cwd)?.delete(id);
      } else {
        detach(id);
      }
    }
    for (const [cwd, ids] of targets) attach(cwd, ids, priorDemand);
  }

  return {
    reconcileObservers(workspaces, inUse) {
      const priorDemand = selectWorkspaceGitTargets(demand).targets;
      const { byId, targets } = selectWorkspaceGitTargets(workspaces);
      demand = byId;
      observeConfigs(byId, true);
      if (inUse) retainInUse(targets, inUse);
      apply(targets, priorDemand);
      filtered = Boolean(inUse);
    },
    syncObservers(workspaces, inUse) {
      const { byId, targets } = selectWorkspaceGitTargets(workspaces);
      observeConfigs(byId, false);
      if (inUse) {
        retainInUse(targets, inUse);
        filtered = true;
      }
      for (const id of byId.keys()) {
        const previous = workspaceStates.get(id);
        if (previous && !targets.get(previous.cwd)?.has(id)) detach(id);
      }
      let priorDemand: WatchTargets | null = null;
      for (const [cwd, ids] of targets) {
        if (ids.size && !subscriptions.has(cwd)) {
          priorDemand = selectWorkspaceGitTargets(demand).targets;
          break;
        }
      }
      for (const [id, workspace] of byId) demand.set(id, workspace);
      for (const [cwd, ids] of targets) attach(cwd, ids, priorDemand);
      for (const [id, workspace] of byId) rememberDescriptorState(id, workspace);
    },
    refreshObservers(mode, inUse) {
      const { targets } = selectWorkspaceGitTargets(demand);
      const targetCount = targets.size;
      if (mode === "off" && filtered) {
        apply(targets, targets);
        filtered = false;
      }
      if (!inUse) return { targetCount, inUseTargetCount: null };
      const inUseTargetCount = retainInUse(targets, inUse);
      if (mode === "in-use") {
        apply(targets, targets);
        filtered = true;
      }
      return { targetCount, inUseTargetCount };
    },
    recordDescriptorState(workspaceId, nextWorkspace) {
      const state = workspaceStates.get(workspaceId);
      const newBranchName = nextWorkspace?.gitRuntime?.currentBranch;
      if (state && onBranchChanged && newBranchName !== undefined) {
        if (newBranchName !== state.lastBranchName) {
          onBranchChanged(workspaceId, state.lastBranchName, newBranchName);
        }
      }
      rememberDescriptorState(workspaceId, nextWorkspace);
    },

    handleBranchSnapshot: (cwd, branchName) => handleBranchSnapshot(resolve(cwd), branchName),

    getMetrics() {
      return {
        watchedDirectoryCount: watchTargets.size,
        workspaceRecordCount: workspaceStates.size,
        subscriptionCount: subscriptions.size,
      };
    },

    removeForWorkspaceId,

    dispose() {
      for (const unsubscribe of subscriptions.values()) {
        unsubscribe();
      }
      subscriptions.clear();
      demand.clear();
      watchTargets.clear();
      workspaceStates.clear();
      for (const watch of configWatches.values()) {
        watch.release();
      }
      configWatches.clear();
      configCwds.clear();
    },
  };
}
