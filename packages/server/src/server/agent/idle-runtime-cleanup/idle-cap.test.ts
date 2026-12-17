import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { ThreadQueueMode } from "../thread-queue/decide.js";
import { createThreadQueue } from "../thread-queue/index.js";
import { createIdleRuntimeCleanup, type RuntimeCleanupCandidate } from "./index.js";

// The idle cap: while more than `idleCap` closable idle agents are open, the cleaner closes the
// lowest-ranked one (unranked first, then the highest rank number, then the longest idle), one
// per sweep, in mode `both`. Other modes only write a `would-close` row (plan: "Idle cap").

const BASE = Date.parse("2026-12-16T12:00:00.000Z");
const MINUTE = 60_000;
/** Well inside the one-hour idle period, so only the idle cap can close anything. */
const SWEEP_AT = BASE + 10 * MINUTE;

class Runtime {
  readonly identity = {};
  busy = false;
  closed = false;
  activity = BASE;
  parentAgentId: string | undefined;
  constructor(readonly id: string) {}
  capture(): RuntimeCleanupCandidate {
    const activity = this.activity;
    return {
      identity: this.identity,
      agentId: this.id,
      parentAgentId: this.parentAgentId,
      provider: "test",
      sessionId: this.id,
      lastActivityAt: activity,
      isEligible: () => !this.closed && !this.busy && this.activity === activity,
      closeIfEligible: async (eligible) => {
        if (!eligible()) return false;
        this.closed = true;
        return true;
      },
    };
  }
}

function scenario(options: {
  mode: ThreadQueueMode;
  idleCap: number;
  ranks: Record<string, number>;
  runtimes: Runtime[];
  protectedIds?: string[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "idle-cap-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ version: 1, mode: options.mode, workingCap: 4, idleCap: options.idleCap }),
  );
  writeFileSync(
    join(dir, "order.json"),
    JSON.stringify({
      version: 1,
      writtenAt: new Date(SWEEP_AT).toISOString(),
      exemptAgentIds: [],
      ranks: options.ranks,
    }),
  );
  let time = SWEEP_AT;
  const threadQueue = createThreadQueue({ dir, now: () => time, workingAgents: () => [] });
  const protectedIds = new Set(options.protectedIds ?? []);
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => options.runtimes.filter((item) => !item.closed).map((item) => item.capture()),
    isProtected: (agentId) => protectedIds.has(agentId),
    schedule: () => () => {},
    threadQueue,
  });
  onTestFinished(() => cleanup.close());
  return {
    sweep: async () => {
      await cleanup.sweep();
      time += 1_000;
    },
    closed: () => options.runtimes.filter((item) => item.closed).map((item) => item.id),
    rows: (): Array<Record<string, unknown>> => {
      const file = join(dir, "decisions.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

/** Four idle agents: three ranked, one unranked; the unranked one is the most recently active. */
function fourIdle() {
  const a = new Runtime("a");
  const b = new Runtime("b");
  b.activity = BASE + 1 * MINUTE;
  const c = new Runtime("c");
  c.activity = BASE + 2 * MINUTE;
  const d = new Runtime("d");
  d.activity = BASE + 3 * MINUTE;
  return { runtimes: [a, b, c, d], ranks: { a: 1, b: 2, c: 3 } };
}

test("Given mode both and four idle agents over an idle cap of two, When the cleaner sweeps, Then it closes one per sweep, unranked first then the highest rank number, down to the cap", async () => {
  // Given
  const { runtimes, ranks } = fourIdle();
  const s = scenario({ mode: "both", idleCap: 2, ranks, runtimes });

  // When / Then
  await s.sweep();
  expect(s.closed()).toEqual(["d"]);
  await s.sweep();
  expect(s.closed()).toEqual(["c", "d"]);
  await s.sweep();
  expect(s.closed()).toEqual(["c", "d"]);
  expect(s.rows()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: "idle-close", agentId: "d" }),
      expect.objectContaining({ event: "idle-close", agentId: "c" }),
    ]),
  );
});

test("Given mode both and two unranked idle agents over the cap, When the cleaner sweeps, Then the longest idle one closes", async () => {
  // Given
  const a = new Runtime("a");
  const newer = new Runtime("newer");
  newer.activity = BASE + 2 * MINUTE;
  const older = new Runtime("older");
  older.activity = BASE + 1 * MINUTE;
  const s = scenario({ mode: "both", idleCap: 2, ranks: { a: 1 }, runtimes: [a, newer, older] });

  // When
  await s.sweep();

  // Then
  expect(s.closed()).toEqual(["older"]);
});

test.each(["shadow", "working"] as const)(
  "Given mode %s and idle agents over the cap, When the cleaner sweeps, Then it closes nothing and writes a would-close row",
  async (mode) => {
    // Given
    const { runtimes, ranks } = fourIdle();
    const s = scenario({ mode, idleCap: 2, ranks, runtimes });

    // When
    await s.sweep();
    await s.sweep();

    // Then
    expect(s.closed()).toEqual([]);
    expect(s.rows()).toContainEqual(
      expect.objectContaining({ event: "would-close", agentId: "d" }),
    );
    expect(s.rows()).not.toContainEqual(expect.objectContaining({ event: "idle-close" }));
  },
);

test("Given idle agents with a queued message or a waiting parent, When the cleaner sweeps in mode both, Then they are never closed and do not count toward the cap", async () => {
  // Given: only "a" is closable, which is within an idle cap of one.
  const a = new Runtime("a");
  const queuedMessage = new Runtime("queued-message");
  const waitingParent = new Runtime("waiting-parent");
  const s = scenario({
    mode: "both",
    idleCap: 1,
    ranks: { a: 1 },
    runtimes: [a, queuedMessage, waitingParent],
    protectedIds: ["queued-message", "waiting-parent"],
  });

  // When
  await s.sweep();
  await s.sweep();

  // Then
  expect(s.closed()).toEqual([]);
  for (const agentId of ["queued-message", "waiting-parent"]) {
    expect(s.rows()).not.toContainEqual(expect.objectContaining({ event: "idle-close", agentId }));
  }
});

test("Given an idle parent whose child is busy, When the cleaner sweeps in mode both over the cap, Then the parent's family is skipped and the next pick closes", async () => {
  // Given
  const parent = new Runtime("parent");
  const child = new Runtime("child");
  child.parentAgentId = "parent";
  child.busy = true;
  const a = new Runtime("a");
  const b = new Runtime("b");
  const s = scenario({
    mode: "both",
    idleCap: 1,
    ranks: { a: 1, b: 2 },
    runtimes: [parent, child, a, b],
  });

  // When
  await s.sweep();

  // Then
  expect(s.closed()).toEqual(["b"]);
  expect(s.rows()).not.toContainEqual(
    expect.objectContaining({ event: "idle-close", agentId: "parent" }),
  );
});
