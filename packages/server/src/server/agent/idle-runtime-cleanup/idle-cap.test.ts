import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { ThreadQueueMode, WorkingAgent } from "../thread-queue/decide.js";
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
  /** The last check before the close refuses it, as a revalidation that fails would. */
  refuseClose = false;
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
        if (this.refuseClose || !eligible()) return false;
        this.closed = true;
        return true;
      },
    };
  }
}

function scenario(options: {
  mode: ThreadQueueMode | "no settings file";
  workingCap?: number;
  working?: WorkingAgent[];
  idleCap: number;
  ranks: Record<string, number>;
  runtimes: Runtime[];
  protectedIds?: string[];
  /** Agents a pending finish subscription names as the child. */
  pendingForChildIds?: string[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "idle-cap-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  if (options.mode !== "no settings file") {
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        version: 1,
        mode: options.mode,
        workingCap: options.workingCap ?? 4,
        idleCap: options.idleCap,
      }),
    );
  }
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
  const threadQueue = createThreadQueue({
    dir,
    now: () => time,
    workingAgents: () => options.working ?? [],
  });
  const protectedIds = new Set(options.protectedIds ?? []);
  const pendingForChildIds = new Set(options.pendingForChildIds ?? []);
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger: createTestLogger(),
    now: () => time,
    runtimes: () => options.runtimes.filter((item) => !item.closed).map((item) => item.capture()),
    isProtected: (agentId) => protectedIds.has(agentId),
    hasPendingForChild: (agentId) => pendingForChildIds.has(agentId),
    schedule: () => () => {},
    threadQueue,
  });
  onTestFinished(() => cleanup.close());
  return {
    threadQueue,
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
    state: (): { idle?: { cap: number; closable: number; nextClose: string | null } } => {
      const file = join(dir, "state.json");
      if (!existsSync(file)) return {};
      return JSON.parse(readFileSync(file, "utf8")) as {
        idle?: { cap: number; closable: number; nextClose: string | null };
      };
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

// Row 1: off, and a missing settings file, mean today's behavior: no cap closes anything.
test.each(["off", "no settings file"] as const)(
  "Given %s and idle agents over the idle cap, When the cleaner sweeps, Then it closes nothing and writes no decision row",
  async (mode) => {
    // Given
    const { runtimes, ranks } = fourIdle();
    const s = scenario({ mode, idleCap: 2, ranks, runtimes });

    // When
    await s.sweep();
    await s.sweep();

    // Then
    expect(s.closed()).toEqual([]);
    expect(s.rows()).toEqual([]);
  },
);

// Row 7: a closed agent comes back on its next message, which waits in the same line.
test("Given mode both, a full working cap and an agent the idle cap closed, When a message for it asks to start, Then it waits first in the same line through the message door", async () => {
  // Given
  const { runtimes, ranks } = fourIdle();
  const s = scenario({
    mode: "both",
    idleCap: 3,
    ranks,
    runtimes,
    workingCap: 1,
    working: [{ agentId: "busy-elsewhere", awaitingPermission: false }],
  });
  await s.sweep();
  expect(s.closed()).toEqual(["d"]);

  // When
  const allowed = s.threadQueue.requestTurnStart("d", "message", SWEEP_AT);

  // Then
  expect(allowed).toBe(false);
  expect(s.threadQueue.placeInLine("d")).toBe(1);
  expect(s.rows()).toContainEqual(
    expect.objectContaining({ event: "wait", agentId: "d", door: "message" }),
  );
});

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

/** `count` idle agents ranked 1..count, so the highest rank number is the lowest-ranked pick. */
function rankedIdle(count: number) {
  const runtimes: Runtime[] = [];
  const ranks: Record<string, number> = {};
  for (let index = 1; index <= count; index++) {
    const runtime = new Runtime(`r${index}`);
    runtime.activity = BASE + index * 1_000;
    runtimes.push(runtime);
    ranks[runtime.id] = index;
  }
  return { runtimes, ranks };
}

// Plan: "Idle cap" and `state.json` `idle` (row 12 of "Tests still to be written"): the state file
// carries the cleaner's own count and pick, protection checks included.
test("Given mode working and eleven closable idle agents over an idle cap of 10, When the cleaner sweeps, Then state.json holds the cap, a closable count of 11 and the lowest-ranked as the next close", async () => {
  // Given
  const { runtimes, ranks } = rankedIdle(11);
  const s = scenario({ mode: "working", idleCap: 10, ranks, runtimes });

  // When
  await s.sweep();

  // Then
  expect(s.closed()).toEqual([]);
  expect(s.state().idle).toEqual({ cap: 10, closable: 11, nextClose: "r11" });
});

test("Given mode working and eleven idle agents over an idle cap of 10 with one named as the child of a pending finish subscription, When the cleaner sweeps, Then state.json counts 10 closable and no next close", async () => {
  // Given
  const { runtimes, ranks } = rankedIdle(11);
  const s = scenario({
    mode: "working",
    idleCap: 10,
    ranks,
    runtimes,
    pendingForChildIds: ["r3"],
  });

  // When
  await s.sweep();

  // Then
  expect(s.closed()).toEqual([]);
  expect(s.state().idle).toEqual({ cap: 10, closable: 10, nextClose: null });
});

test("Given mode working and five closable idle agents over an idle cap of 3, When the cleaner sweeps, Then state.json holds cap 3 and names the pick as the next close", async () => {
  // Given
  const { runtimes, ranks } = rankedIdle(5);
  const s = scenario({ mode: "working", idleCap: 3, ranks, runtimes });

  // When
  await s.sweep();

  // Then
  expect(s.state().idle).toEqual({ cap: 3, closable: 5, nextClose: "r5" });
});

// Plan: "Idle cap" (row 13 of "Tests still to be written"): `would-close` per change of pick, and
// `idle-close` only for a close that happened.
test("Given mode working and the same pick over three sweeps, When the cleaner sweeps three times, Then exactly one would-close row is written", async () => {
  // Given
  const { runtimes, ranks } = fourIdle();
  const s = scenario({ mode: "working", idleCap: 2, ranks, runtimes });

  // When
  await s.sweep();
  await s.sweep();
  await s.sweep();

  // Then
  expect(s.rows().filter((row) => row.event === "would-close")).toEqual([
    expect.objectContaining({ agentId: "d" }),
  ]);
});

test("Given mode both and a pick whose close the last check refuses, When the cleaner sweeps and then sweeps again once the close is allowed, Then no idle-close row is written for the refusal and exactly one for the close that succeeded", async () => {
  // Given
  const a = new Runtime("a");
  const pick = new Runtime("pick");
  pick.refuseClose = true;
  const s = scenario({ mode: "both", idleCap: 1, ranks: { a: 1 }, runtimes: [a, pick] });

  // When
  await s.sweep();

  // Then
  expect(s.closed()).toEqual([]);
  expect(s.rows()).not.toContainEqual(expect.objectContaining({ event: "idle-close" }));

  // When
  pick.refuseClose = false;
  await s.sweep();
  await s.sweep();

  // Then
  expect(s.closed()).toEqual(["pick"]);
  expect(s.rows().filter((row) => row.event === "idle-close")).toEqual([
    expect.objectContaining({ agentId: "pick" }),
  ]);
});
