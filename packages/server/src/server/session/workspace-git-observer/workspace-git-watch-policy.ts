import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import { workspaceGitWatchDirectory } from "./workspace-git-observer-service.js";

/**
 * Hours a human prompt keeps a workspace "in use". The server keeps the last human prompt time per
 * workspace in memory (agent storage's prompt index; background and internal agents excluded), so
 * this window costs no disk read. One working day keeps live badges on every workspace prompted today.
 */
export const WORKSPACE_GIT_WATCH_DEFAULT_RECENT_HOURS = 24;

const settingsSchema = z.object({
  mode: z.enum(["off", "in-use"]),
  recentHours: z.number().positive().optional(),
});

export interface WorkspaceGitWatchSettings {
  mode: "off" | "in-use";
  recentHours: number;
}

const OFF: WorkspaceGitWatchSettings = {
  mode: "off",
  recentHours: WORKSPACE_GIT_WATCH_DEFAULT_RECENT_HOURS,
};

/**
 * Reads `<dir>/settings.json` on every call and re-parses only when the text changes, the same way the
 * agent thread queue reads its mode (agent/thread-queue/index.ts), so the filter turns on and off
 * without a restart. A missing or invalid file means off.
 */
export function createWorkspaceGitWatchSettingsReader({
  dir,
  onError,
}: {
  dir: string;
  onError: (error: unknown) => void;
}): () => Promise<WorkspaceGitWatchSettings> {
  let lastText: string | undefined;
  let settings = OFF;
  return async () => {
    let text: string | undefined;
    try {
      text = await readFile(join(dir, "settings.json"), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) onError(error);
    }
    if (text === lastText) return settings;
    lastText = text;
    if (text === undefined) {
      settings = OFF;
      return settings;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Reported below.
    }
    const result = settingsSchema.safeParse(parsed);
    if (!result.success)
      onError(new Error(`Invalid ${join(dir, "settings.json")}; workspace git watch filter off`));
    settings = result.success
      ? {
          mode: result.data.mode,
          recentHours: result.data.recentHours ?? WORKSPACE_GIT_WATCH_DEFAULT_RECENT_HOURS,
        }
      : OFF;
    return settings;
  };
}

type WatchCandidate = Pick<
  WorkspaceDescriptorPayload,
  "id" | "workspaceDirectory" | "workspaceKind"
>;

export interface WorkspaceGitWatchPlan<T extends WatchCandidate> {
  inUse: T[];
  /** Distinct git directories the full list would watch. */
  targetCount: number;
  /** Distinct git directories left after the in-use rule. */
  inUseTargetCount: number;
}

export function planWorkspaceGitWatch<T extends WatchCandidate>(
  workspaces: readonly T[],
  inUseWorkspaceIds: ReadonlySet<string>,
): WorkspaceGitWatchPlan<T> {
  const inUse = workspaces.filter((workspace) => inUseWorkspaceIds.has(workspace.id));
  return {
    inUse,
    targetCount: countWatchDirectories(workspaces),
    inUseTargetCount: countWatchDirectories(inUse),
  };
}

function countWatchDirectories(workspaces: readonly WatchCandidate[]): number {
  const directories = new Set<string>();
  for (const workspace of workspaces) {
    const directory = workspaceGitWatchDirectory(workspace);
    if (directory) directories.add(directory);
  }
  return directories.size;
}
