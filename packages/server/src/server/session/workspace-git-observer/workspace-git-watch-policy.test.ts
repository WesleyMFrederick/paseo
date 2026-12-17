import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createWorkspaceGitWatchSettingsReader } from "./workspace-git-watch-policy.js";

describe("workspace git watch settings", () => {
  let dir: string;

  function setup() {
    dir = mkdtempSync(join(tmpdir(), "workspace-git-watch-"));
    const onError = vi.fn();
    return {
      read: createWorkspaceGitWatchSettingsReader({ dir, onError }),
      file: join(dir, "settings.json"),
      onError,
    };
  }

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("settings reader treats a missing file as off", async () => {
    const { read, onError } = setup();
    expect((await read()).mode).toBe("off");
    expect(onError).not.toHaveBeenCalled();
  });

  test("settings reader picks up a mode change without a restart", async () => {
    const { read, file } = setup();
    writeFileSync(file, JSON.stringify({ mode: "off" }));
    expect((await read()).mode).toBe("off");
    writeFileSync(file, JSON.stringify({ mode: "in-use", recentHours: 6 }));
    expect(await read()).toEqual({ mode: "in-use", recentHours: 6 });
    rmSync(file);
    expect((await read()).mode).toBe("off");
  });

  test("settings reader falls back to off and reports an invalid file", async () => {
    const { read, file, onError } = setup();
    writeFileSync(file, JSON.stringify({ mode: "in-use" }));
    expect((await read()).mode).toBe("in-use");
    writeFileSync(file, "{");
    expect((await read()).mode).toBe("off");
    expect((await read()).mode).toBe("off");
    expect(onError).toHaveBeenCalledTimes(1);
    writeFileSync(file, JSON.stringify({ mode: "in-use", recentHours: 0 }));
    expect((await read()).mode).toBe("off");
    expect(onError).toHaveBeenCalledTimes(2);
  });

  test("Given a one-year limit, when recentHours rises from 8760 to 8760.5, then filtering switches off", async () => {
    const { read, file, onError } = setup();
    writeFileSync(file, JSON.stringify({ mode: "in-use", recentHours: 8760 }));
    expect(await read()).toEqual({ mode: "in-use", recentHours: 8760 });
    writeFileSync(file, JSON.stringify({ mode: "in-use", recentHours: 8760.5 }));
    expect((await read()).mode).toBe("off");
    expect(onError).toHaveBeenCalledOnce();
  });

  test.each(["1e10", "0", "-1", '"24"', "1e999", "Infinity"])(
    "Given recentHours %s, when settings are read twice, then filtering is off and reported once",
    async (hours) => {
      const { read, file, onError } = setup();
      writeFileSync(file, `{"mode":"in-use","recentHours":${hours}}`);
      expect((await read()).mode).toBe("off");
      expect((await read()).mode).toBe("off");
      expect(onError).toHaveBeenCalledOnce();
    },
  );
});
