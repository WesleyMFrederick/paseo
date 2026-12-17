import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { planTypecheck } from "./precommit-typecheck.mjs";

const home = path.resolve("/home/dev");
const defaultPlugin = path.join(
  home,
  "Documents",
  "ObsidianVault",
  "0_SoftwareDevelopment",
  "cc-workflows-plugin",
);
const repo = path.resolve("/work/paseo");
const entryOf = (plugin) => path.join(plugin, "src", "test-run-lock", "exec-cli.ts");

test("waits in the heavy line when bun and the plugin checkout are present", () => {
  const plan = planTypecheck({
    env: {},
    cwd: repo,
    homedir: home,
    exists: (file) => file === entryOf(defaultPlugin),
    hasBun: true,
  });
  assert.deepEqual(plan, {
    line: true,
    command: [
      "bun",
      "run",
      "--cwd",
      defaultPlugin,
      "test-queue",
      "typecheck",
      "--cwd",
      repo,
      "--",
      "npm",
      "run",
      "typecheck",
    ],
  });
});

test("PASEO_HEAVY_LINE_PLUGIN points at another plugin checkout", () => {
  const plugin = path.resolve("/opt/plugin");
  const plan = planTypecheck({
    env: { PASEO_HEAVY_LINE_PLUGIN: plugin },
    cwd: repo,
    homedir: home,
    exists: (file) => file === entryOf(plugin),
    hasBun: true,
  });
  assert.equal(plan.line, true);
  assert.equal(plan.command[3], plugin);
});

test("runs the plain typecheck when the plugin checkout is missing", () => {
  const plugin = path.resolve("/nowhere");
  const plan = planTypecheck({
    env: { PASEO_HEAVY_LINE_PLUGIN: plugin },
    cwd: repo,
    homedir: home,
    exists: () => false,
    hasBun: true,
  });
  assert.deepEqual(plan, {
    line: false,
    reason: `no heavy line at ${plugin}`,
    command: ["npm", "run", "typecheck"],
  });
});

test("runs the plain typecheck when bun is not installed", () => {
  const plan = planTypecheck({
    env: {},
    cwd: repo,
    homedir: home,
    exists: () => true,
    hasBun: false,
  });
  assert.deepEqual(plan, {
    line: false,
    reason: "bun not found",
    command: ["npm", "run", "typecheck"],
  });
});
