// Pre-commit typecheck. On a machine with the cc-workflows-plugin heavy line (`bun` plus the
// plugin checkout), the typecheck waits for the line's one machine-wide typecheck slot, so a
// commit never starts tsgo beside another heavy run. Anywhere else it runs the plain command.
// PASEO_HEAVY_LINE_PLUGIN names the plugin checkout when it lives somewhere other than the default.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const DEFAULT_PLUGIN = path.join(
  "Documents",
  "ObsidianVault",
  "0_SoftwareDevelopment",
  "cc-workflows-plugin",
);
const LINE_ENTRY = path.join("src", "test-run-lock", "exec-cli.ts");
const TYPECHECK = ["npm", "run", "typecheck"];

export function planTypecheck({ env, cwd, homedir, exists, hasBun }) {
  const plugin = env.PASEO_HEAVY_LINE_PLUGIN || path.join(homedir, DEFAULT_PLUGIN);
  if (!hasBun) return { line: false, reason: "bun not found", command: TYPECHECK };
  if (!exists(path.join(plugin, LINE_ENTRY))) {
    return { line: false, reason: `no heavy line at ${plugin}`, command: TYPECHECK };
  }
  return {
    line: true,
    command: [
      "bun",
      "run",
      "--cwd",
      plugin,
      "test-queue",
      "typecheck",
      "--cwd",
      cwd,
      "--",
      ...TYPECHECK,
    ],
  };
}

function main() {
  const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
  const plan = planTypecheck({
    env: process.env,
    cwd: process.cwd(),
    homedir: os.homedir(),
    exists: existsSync,
    hasBun,
  });
  if (!plan.line) {
    process.stderr.write(`precommit typecheck: ${plan.reason}; running without the heavy line\n`);
  }
  const [command, ...args] = plan.command;
  const result = spawnSync(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

if (isMainModule(import.meta.url)) main();
