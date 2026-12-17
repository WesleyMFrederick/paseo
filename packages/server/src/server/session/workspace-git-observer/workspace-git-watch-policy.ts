import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * Hours a human prompt keeps a workspace "in use". The server keeps the last human prompt time per
 * workspace in memory (agent storage's prompt index; background and internal agents excluded), so
 * this window costs no disk read. One working day keeps live badges on every workspace prompted today.
 */
export const WORKSPACE_GIT_WATCH_DEFAULT_RECENT_HOURS = 24;

const settingsSchema = z.object({
  mode: z.enum(["off", "in-use"]),
  recentHours: z.number().finite().positive().max(8760).optional(),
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
 * The server timer reads settings once per tick. Only changed text is parsed or reported.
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

export class WorkspaceGitWatchCache {
  settings = OFF;
  promptTimes: ReadonlyMap<string, string> = new Map();

  constructor(
    private readonly readSettings: () => Promise<WorkspaceGitWatchSettings>,
    private readonly readPromptTimes: () => Promise<ReadonlyMap<string, string>>,
  ) {}

  async refresh(): Promise<void> {
    const settings = await this.readSettings();
    // Publish the settings and prompt index together so a watch never sees a half-ready rule.
    if (settings.mode === "in-use") this.promptTimes = await this.readPromptTimes();
    this.settings = settings;
  }
}
