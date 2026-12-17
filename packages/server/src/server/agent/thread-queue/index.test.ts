import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ThreadQueueMode, WorkingAgent } from "./decide.js";
import { createThreadQueue, describeHeldTurn, type ThreadQueue } from "./index.js";

const START = Date.parse("2026-12-16T12:00:00.000Z");
const ORDER_STALE_MS = 5 * 60_000;

interface Row {
  ts: string;
  event: string;
  agentId?: string;
  door?: string;
  messageIds?: string[];
  rank?: number | null;
}

let dir: string;
let clock: number;
let working: WorkingAgent[];
let queue: ThreadQueue;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "thread-queue-"));
  clock = START;
  working = [];
  queue = createThreadQueue({ dir, now: () => clock, workingAgents: () => working });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function busy(...agentIds: string[]): WorkingAgent[] {
  return agentIds.map((agentId) => ({ agentId, awaitingPermission: false }));
}

function writeSettings(mode: ThreadQueueMode, workingCap = 1, idleCap = 10): void {
  writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 1, mode, workingCap, idleCap }),
  );
}

function writeOrder(ranks: Record<string, number>, writtenAt = clock): void {
  writeFileSync(
    path.join(dir, "order.json"),
    JSON.stringify({
      version: 1,
      writtenAt: new Date(writtenAt).toISOString(),
      exemptAgentIds: [],
      ranks,
    }),
  );
}

function rows(): Row[] {
  const file = path.join(dir, "decisions.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Row);
}

function rowsOf(event: string): Row[] {
  return rows().filter((row) => row.event === event);
}

describe("settings file", () => {
  test("Given no settings file and a full line, When an agent asks, Then it is let in and no gate row is written", () => {
    working = busy("w1", "w2", "w3", "w4");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    expect(rows().filter((row) => row.event !== "config-error")).toEqual([]);
  });

  test("Given settings that are not JSON, When an agent asks twice, Then it is let in and one config-error row is written", () => {
    writeFileSync(path.join(dir, "settings.json"), "{ not json");
    working = busy("w1", "w2");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    expect(rowsOf("config-error")).toHaveLength(1);
    expect([...rowsOf("wait"), ...rowsOf("admit")]).toEqual([]);
  });

  test.each([
    ["an unknown version", { version: 2, mode: "working", workingCap: 1, idleCap: 10 }],
    ["an unknown mode", { version: 1, mode: "strict", workingCap: 1, idleCap: 10 }],
    ["a negative idle cap", { version: 1, mode: "working", workingCap: 1, idleCap: -1 }],
  ])(
    "Given settings with %s, When an agent asks at a full line, Then the rule is off and it is let in",
    (_label, body) => {
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify(body));
      working = busy("w1", "w2");
      expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
      expect(rowsOf("config-error")).toHaveLength(1);
      expect(rowsOf("wait")).toEqual([]);
    },
  );

  test("Given a working cap of 0, When an agent asks, Then the cap is refused as invalid and the agent is let in", () => {
    writeSettings("working", 0);
    working = busy("w1");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    expect(rowsOf("config-error")).toHaveLength(1);
    expect(rowsOf("wait")).toEqual([]);
  });

  test("Given mode off and a full line, When an agent asks, Then it is let in and no decision row is written", () => {
    writeSettings("off", 1);
    working = busy("w1", "w2");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    expect(rows().filter((row) => row.event !== "settings-change")).toEqual([]);
  });

  test("Given an agent held at the cap, When settings switch to off between asks, Then the next ask lets it in and the change is logged", () => {
    writeSettings("working", 1);
    working = busy("w1");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(false);
    writeSettings("off", 1);
    clock += 2_000;
    expect(queue.requestTurnStart("a", "message", clock - 2_000)).toBe(true);
    expect(rowsOf("settings-change").length).toBeGreaterThanOrEqual(1);
  });
});

describe("order file", () => {
  /** Two agents wait at a full line of cap 1; then the slot frees and both ask again, `minor` first. */
  function raceForOneSlot(): { minor: boolean; important: boolean } {
    working = busy("w1");
    queue.requestTurnStart("minor", "message", clock - 60_000);
    queue.requestTurnStart("important", "message", clock - 1_000);
    working = [];
    const minor = queue.requestTurnStart("minor", "message", clock - 60_000);
    const important = queue.requestTurnStart("important", "message", clock - 1_000);
    return { minor, important };
  }

  test.each([
    ["missing", () => {}],
    ["invalid", () => writeFileSync(path.join(dir, "order.json"), "[1, 2")],
  ])(
    "Given the order file is %s, When one slot frees for two waiters, Then the one waiting longer goes first",
    (_label, arrange) => {
      writeSettings("working", 1);
      arrange();
      expect(raceForOneSlot()).toEqual({ minor: true, important: false });
    },
  );

  test("Given a fresh order, When one slot frees for two waiters, Then the higher-ranked one goes first", () => {
    writeSettings("working", 1);
    writeOrder({ important: 1, minor: 5 });
    expect(raceForOneSlot()).toEqual({ minor: false, important: true });
  });

  test("Given two waiters sharing one rank, When one slot frees, Then the one waiting longer goes first", () => {
    writeSettings("working", 1);
    writeOrder({ important: 2, minor: 2 });
    expect(raceForOneSlot()).toEqual({ minor: true, important: false });
  });

  test("Given an order older than 5 minutes, When agents ask twice, Then one order-stale row is written", () => {
    writeSettings("working", 1);
    writeOrder({ a: 1 }, clock - ORDER_STALE_MS - 1_000);
    queue.requestTurnStart("a", "message", clock);
    queue.requestTurnStart("b", "message", clock);
    expect(rowsOf("order-stale")).toHaveLength(1);
    expect(rowsOf("order-fresh")).toEqual([]);
  });

  test("Given a stale order ranking A before B and B waiting longer, When one slot frees, Then A is let in first and exactly one order-stale row is written", () => {
    writeSettings("working", 1);
    writeOrder({ A: 1, B: 2 }, clock - ORDER_STALE_MS - 1_000);
    working = busy("w1");
    expect(queue.requestTurnStart("B", "message", clock - 60_000)).toBe(false);
    expect(queue.requestTurnStart("A", "message", clock - 1_000)).toBe(false);
    working = [];
    expect(queue.requestTurnStart("B", "message", clock - 60_000)).toBe(false);
    expect(queue.placeInLine("B")).toBe(2);
    expect(queue.requestTurnStart("A", "message", clock - 1_000)).toBe(true);
    expect(rowsOf("order-stale")).toHaveLength(1);
  });

  test("Given a stale order, When the order is rewritten, Then an order-fresh row is written and its ranks decide the line", () => {
    writeSettings("working", 1);
    working = busy("w1");
    writeOrder({ important: 1, minor: 5 }, clock - ORDER_STALE_MS - 1_000);
    queue.requestTurnStart("probe", "message", clock);
    expect(rowsOf("order-stale")).toHaveLength(1);
    writeOrder({ important: 1, minor: 5 });
    expect(raceForOneSlot()).toEqual({ minor: false, important: true });
    expect(rowsOf("order-fresh")).toHaveLength(1);
  });
});

describe("decision rows", () => {
  test("Given a ranked and an unranked agent held at the cap, When their wait rows are written, Then each carries its rank or null", () => {
    writeSettings("working", 1);
    writeOrder({ ranked: 3 });
    working = busy("w1");
    queue.requestTurnStart("ranked", "message", clock);
    queue.requestTurnStart("unranked", "message", clock);
    expect(rowsOf("wait")).toEqual([
      expect.objectContaining({ agentId: "ranked", rank: 3 }),
      expect.objectContaining({ agentId: "unranked", rank: null }),
    ]);
  });

  test("Given a full line, When an agent asks twice and then a slot frees, Then one wait row and one admit row carry its id and door", () => {
    writeSettings("working", 1);
    working = busy("w1");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(false);
    clock += 2_000;
    expect(queue.requestTurnStart("a", "message", START)).toBe(false);
    working = [];
    clock += 2_000;
    expect(queue.requestTurnStart("a", "message", START)).toBe(true);
    expect(rowsOf("wait")).toEqual([expect.objectContaining({ agentId: "a", door: "message" })]);
    expect(rowsOf("admit")).toEqual([expect.objectContaining({ agentId: "a", door: "message" })]);
  });

  test("Given mode shadow and a full line, When an agent asks, Then it is let in and a would-wait row is written", () => {
    writeSettings("shadow", 1);
    working = busy("w1");
    expect(queue.requestTurnStart("a", "first-prompt", clock)).toBe(true);
    expect(rowsOf("would-wait")).toEqual([
      expect.objectContaining({ agentId: "a", door: "first-prompt" }),
    ]);
    expect(rowsOf("wait")).toEqual([]);
  });

  test("Given two waiters, When their places are read, Then each shows its place and an unknown agent shows none", () => {
    writeSettings("working", 1);
    working = busy("w1");
    queue.requestTurnStart("first", "message", clock - 9_000);
    queue.requestTurnStart("second", "message", clock - 1_000);
    expect(queue.placeInLine("first")).toBe(1);
    expect(queue.placeInLine("second")).toBe(2);
    expect(queue.placeInLine("nobody")).toBeNull();
  });

  test("Given a dropped batch, When the discard is noted, Then a discard row lists its message ids", () => {
    writeSettings("working", 1);
    queue.noteDiscard("a", ["m1", "m2"]);
    expect(rowsOf("discard")).toEqual([
      expect.objectContaining({ agentId: "a", messageIds: ["m1", "m2"] }),
    ]);
  });

  test("Given starts the rule never saw, When they are noted, Then direct and ungated rows carry their doors", () => {
    writeSettings("working", 1);
    queue.noteUnaskedStart("a", "direct", "user");
    queue.noteUnaskedStart("b", "ungated", "schedule");
    expect(rowsOf("direct")).toEqual([expect.objectContaining({ agentId: "a", door: "user" })]);
    expect(rowsOf("ungated")).toEqual([
      expect.objectContaining({ agentId: "b", door: "schedule" }),
    ]);
  });
});

describe("idle cap", () => {
  const candidates = [
    { agentId: "top", idleSince: START - 1_000 },
    { agentId: "bottom", idleSince: START - 2_000 },
  ];

  test("Given mode both and one idle thread over the cap, When asked to pick, Then the lowest-ranked one is returned and an idle-close row written", () => {
    writeSettings("both", 4, 1);
    writeOrder({ top: 1, bottom: 3 });
    expect(queue.pickIdleToClose(candidates)).toBe("bottom");
    expect(rowsOf("idle-close")).toEqual([expect.objectContaining({ agentId: "bottom" })]);
  });

  test.each(["shadow", "working"] as const)(
    "Given mode %s and one idle thread over the cap, When asked to pick, Then nothing closes and a would-close row names it",
    (mode) => {
      writeSettings(mode, 4, 1);
      writeOrder({ top: 1, bottom: 3 });
      expect(queue.pickIdleToClose(candidates)).toBeNull();
      expect(rowsOf("would-close")).toEqual([expect.objectContaining({ agentId: "bottom" })]);
      expect(rowsOf("idle-close")).toEqual([]);
    },
  );

  test("Given an idle cap of 0, When the settings are read and the pick is asked in turn, Then they are accepted and every closable idle thread is returned one by one", () => {
    // Given
    writeSettings("both", 4, 0);
    writeOrder({ top: 1, bottom: 3 });
    let open = [
      { agentId: "top", idleSince: START - 1_000 },
      { agentId: "bottom", idleSince: START - 2_000 },
      { agentId: "unranked", idleSince: START - 500 },
    ];

    // When
    const picks: Array<string | null> = [];
    for (let turn = 0; turn < 4; turn++) {
      const pick = queue.pickIdleToClose(open);
      picks.push(pick);
      open = open.filter((candidate) => candidate.agentId !== pick);
    }

    // Then
    expect(rowsOf("config-error")).toEqual([]);
    expect(picks).toEqual(["unranked", "bottom", "top", null]);
    expect(rowsOf("idle-close").map((row) => row.agentId)).toEqual(["unranked", "bottom", "top"]);
  });
});

describe("held-turn sentence", () => {
  test("Given a held turn, When the sentence is built, Then it names the place in line, the working count and the cap", () => {
    const sentence = describeHeldTurn({ working: 5, cap: 4, place: 3 });
    expect(sentence).toMatch(/\b3\b/);
    expect(sentence).toMatch(/\b5\b/);
    expect(sentence).toMatch(/\b4\b/);
    expect(sentence).toMatch(/again/i);
  });
});
