import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { SLOT_HOLD_MS, STALL_AFTER_MS, type ThreadQueueMode, type WorkingAgent } from "./decide.js";
import { createThreadQueue, describeHeldTurn, type ThreadQueue } from "./index.js";

const START = Date.parse("2026-12-16T12:00:00.000Z");
const ORDER_STALE_MS = 5 * 60_000;

interface Row {
  ts: string;
  event: string;
  mode?: string;
  agentId?: string;
  door?: string;
  messageIds?: string[];
  rank?: number | null;
  waitedMs?: number;
  working?: number;
  cap?: number;
}

let dir: string;
let clock: number;
let working: WorkingAgent[];
let queue: ThreadQueue;

beforeEach(() => {
  dir = createTempDirSync("thread-queue-", { cleanup: "manual" });
  clock = START;
  working = [];
  queue = createThreadQueue({ dir, now: () => clock, workingAgents: () => working });
});

afterEach(() => {
  removeTempDirSync(dir);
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

/** The agent enters the working set, as the daemon's agent-state subscription reports it. */
function startsWorking(agentId: string): void {
  working = [...working.filter((entry) => entry.agentId !== agentId), ...busy(agentId)];
  queue.noteAgentState?.(agentId, { working: true, awaitingPermission: false });
}

/** The agent's turn ends and it leaves the working set. */
function stopsWorking(agentId: string): void {
  working = working.filter((entry) => entry.agentId !== agentId);
  queue.noteAgentState?.(agentId, { working: false, awaitingPermission: false });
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

  // Row 8: the step 3 report's window starts at the settings-change row, so every mode change the
  // running daemon sees is logged, including the first after a start with no settings file.
  test("Given a daemon started with no settings file, When the first mode is set while it runs, Then one settings-change row carries the new mode", () => {
    // Given
    working = busy("w1");
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);

    // When
    writeSettings("shadow");
    clock += 2_000;
    queue.requestTurnStart("a", "message", clock);
    queue.status();

    // Then
    expect(rowsOf("settings-change")).toEqual([expect.objectContaining({ mode: "shadow" })]);
  });

  test("Given a daemon started with a settings file, When it reads the file and then the mode changes twice, Then the start logs nothing and each change writes one row with its new mode", () => {
    // Given
    writeSettings("shadow");
    queue = createThreadQueue({ dir, now: () => clock, workingAgents: () => working });
    queue.requestTurnStart("a", "message", clock);
    queue.status();
    expect(rowsOf("settings-change")).toEqual([]);

    // When
    writeSettings("working");
    queue.status();
    queue.status();
    writeSettings("off");
    queue.status();

    // Then
    expect(rowsOf("settings-change").map((row) => row.mode)).toEqual(["working", "off"]);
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

  test("Given starts the rule never saw, When they are noted and each agent then enters the working set, Then direct and ungated rows carry their doors only once the start happens", () => {
    // Given
    writeSettings("working", 1);

    // When: noted only
    queue.noteUnaskedStart("a", "direct", "user");
    queue.noteUnaskedStart("b", "ungated", "schedule");

    // Then
    expect([...rowsOf("direct"), ...rowsOf("ungated")]).toEqual([]);

    // When: they start
    startsWorking("a");
    startsWorking("b");

    // Then
    expect(rowsOf("direct")).toEqual([expect.objectContaining({ agentId: "a", door: "user" })]);
    expect(rowsOf("ungated")).toEqual([
      expect.objectContaining({ agentId: "b", door: "schedule" }),
    ]);
  });
});

// Plan: "A start is counted when it happens, not when it is asked for" (rows 6 to 9 of "Tests
// still to be written"). Rows `start`, `direct` and `ungated` are written when an agent enters the
// working set, never at the ask, and `working` on them counts the other agents working then.
describe("start rows", () => {
  test("Given a working cap of 2 and one other working, When an agent is let in at the last free slot and never starts, Then no start row is written and after 120 seconds the slot is free again", () => {
    // Given
    writeSettings("working", 2);
    working = busy("w1");

    // When
    expect(queue.requestTurnStart("withdrawn", "message", clock)).toBe(true);
    clock += 1_000;
    const beforeExpiry = queue.requestTurnStart("next", "message", clock);
    clock += SLOT_HOLD_MS;
    const afterExpiry = queue.requestTurnStart("next", "message", clock - SLOT_HOLD_MS);
    startsWorking("next");

    // Then
    expect(beforeExpiry).toBe(false);
    expect(afterExpiry).toBe(true);
    expect(rowsOf("start")).toEqual([
      expect.objectContaining({ agentId: "next", door: "message", working: 1, cap: 2 }),
    ]);
  });

  test("Given mode shadow, a cap of 1 and one other working, When an agent asks, the other turn ends, and the agent then starts, Then one start row carries the working count at the start, below the cap", () => {
    // Given
    writeSettings("shadow", 1);
    working = busy("w1");

    // When
    expect(queue.requestTurnStart("a", "message", clock)).toBe(true);
    clock += 1_000;
    stopsWorking("w1");
    clock += 4_000;
    startsWorking("a");

    // Then
    expect(rowsOf("would-wait")).toEqual([expect.objectContaining({ agentId: "a" })]);
    expect(rowsOf("start")).toEqual([
      expect.objectContaining({
        agentId: "a",
        door: "message",
        working: 0,
        cap: 1,
        waitedMs: 5_000,
      }),
    ]);
  });

  test("Given an agent the rule was never asked about, When it enters the working set and three more state changes follow in the same turn, Then one ungated row with door unknown is written", () => {
    // Given
    writeSettings("working", 4);
    working = busy("w1");

    // When
    startsWorking("u");
    for (let change = 0; change < 3; change++) {
      clock += 1_000;
      queue.noteAgentState?.("u", { working: true, awaitingPermission: false });
    }

    // Then
    expect(rowsOf("ungated")).toEqual([
      expect.objectContaining({ agentId: "u", door: "unknown", working: 1, cap: 4 }),
    ]);
    expect([...rowsOf("start"), ...rowsOf("direct")]).toEqual([]);
  });

  test("Given a USER start noted for an agent, When it enters the working set, Then one direct row with door user is written at the start", () => {
    // Given
    writeSettings("working", 4);
    queue.noteUnaskedStart("d", "direct", "user");

    // When
    startsWorking("d");
    queue.noteAgentState?.("d", { working: true, awaitingPermission: false });

    // Then
    expect(rowsOf("direct")).toEqual([
      expect.objectContaining({ agentId: "d", door: "user", working: 0, cap: 4 }),
    ]);
    expect(rowsOf("direct")[0]?.waitedMs).toBeUndefined();
    expect(rowsOf("ungated")).toEqual([]);
  });

  test("Given a USER start noted more than 120 seconds before the agent starts, When it enters the working set, Then the note is forgotten and the start is ungated with door unknown", () => {
    // Given
    writeSettings("working", 4);
    queue.noteUnaskedStart("late", "direct", "user");

    // When
    clock += SLOT_HOLD_MS + 1_000;
    startsWorking("late");

    // Then
    expect(rowsOf("direct")).toEqual([]);
    expect(rowsOf("ungated")).toEqual([
      expect.objectContaining({ agentId: "late", door: "unknown" }),
    ]);
  });

  test("Given an always-allowed agent, When it is asked about and enters the working set, Then one ungated row with door exempt is written", () => {
    // Given
    writeSettings("working", 1);
    writeFileSync(
      path.join(dir, "order.json"),
      JSON.stringify({
        version: 1,
        writtenAt: new Date(clock).toISOString(),
        exemptAgentIds: ["chief"],
        ranks: {},
      }),
    );
    working = busy("w1");

    // When
    expect(queue.requestTurnStart("chief", "message", clock)).toBe(true);
    startsWorking("chief");
    queue.noteAgentState?.("chief", { working: true, awaitingPermission: false });

    // Then
    expect(rowsOf("ungated")).toEqual([
      expect.objectContaining({ agentId: "chief", door: "exempt", working: 1, cap: 1 }),
    ]);
    expect(rowsOf("start")).toEqual([]);
  });

  test("Given a rank 1 agent first in line at a full cap with nobody let in for 10 minutes, When it asks again, Then the stall valve lets it in with a stall-admit row and its start row carries the whole wait", () => {
    // Given
    writeSettings("working", 1);
    writeOrder({ a: 1 });
    working = busy("w1");
    expect(queue.requestTurnStart("a", "message", START)).toBe(false);

    // When
    clock = START + STALL_AFTER_MS;
    const answer = queue.requestTurnStart("a", "message", START);
    clock += 1_000;
    startsWorking("a");

    // Then
    expect(answer).toBe(true);
    expect(rowsOf("stall-admit")).toEqual([
      expect.objectContaining({ agentId: "a", door: "message", rank: 1 }),
    ]);
    expect(rowsOf("admit")).toEqual([]);
    expect(rowsOf("start")).toEqual([
      expect.objectContaining({ agentId: "a", door: "message", working: 1, cap: 1 }),
    ]);
    expect(rowsOf("start")[0]?.waitedMs).toBeGreaterThanOrEqual(STALL_AFTER_MS);
  });

  test("Given an agent waiting in line, When the USER types into it and it starts, Then one direct row carries its wait", () => {
    // Given
    writeSettings("working", 1);
    working = busy("w1");
    expect(queue.requestTurnStart("b", "message", START)).toBe(false);

    // When
    clock = START + 30_000;
    queue.noteUnaskedStart("b", "direct", "user");
    startsWorking("b");

    // Then
    expect(rowsOf("direct")).toEqual([
      expect.objectContaining({ agentId: "b", door: "user", waitedMs: 30_000 }),
    ]);
    expect(rowsOf("start")).toEqual([]);
  });

  // Row 3: a held first prompt is asked about again through the message line, yet its rows keep
  // the door it came through.
  test("Given a first prompt held at the cap, When its later asks come through the message door and it starts, Then its wait, admit and start rows all keep door first-prompt", () => {
    // Given
    writeSettings("working", 1);
    working = busy("w1");
    expect(queue.requestTurnStart("child", "first-prompt", START)).toBe(false);
    clock = START + 2_000;
    expect(queue.requestTurnStart("child", "message", START)).toBe(false);

    // When
    stopsWorking("w1");
    clock = START + 4_000;
    expect(queue.requestTurnStart("child", "message", START)).toBe(true);
    startsWorking("child");

    // Then
    const childRows = rows().filter((row) => row.agentId === "child");
    expect(childRows.map(({ event, door }) => ({ event, door }))).toEqual([
      { event: "wait", door: "first-prompt" },
      { event: "admit", door: "first-prompt" },
      { event: "start", door: "first-prompt" },
    ]);
    expect(childRows[2]?.waitedMs).toBe(4_000);
  });
});

describe("idle cap", () => {
  const candidates = [
    { agentId: "top", idleSince: START - 1_000 },
    { agentId: "bottom", idleSince: START - 2_000 },
  ];

  test("Given mode both and one idle thread over the cap, When asked to pick, Then the lowest-ranked one is returned and an idle-close row is written only once its close is noted", () => {
    // Given
    writeSettings("both", 4, 1);
    writeOrder({ top: 1, bottom: 3 });

    // When
    const pick = queue.pickIdleToClose(candidates);

    // Then
    expect(pick).toBe("bottom");
    expect(rowsOf("idle-close")).toEqual([]);

    // When
    queue.noteIdleClosed?.("bottom");

    // Then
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

  test("Given an idle cap of 0, When the settings are read and the pick is asked in turn, Then they are accepted, every closable idle thread is returned one by one, and each idle-close row follows its noted close", () => {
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
    const idleClosesBeforeNote: number[] = [];
    for (let turn = 0; turn < 4; turn++) {
      const pick = queue.pickIdleToClose(open);
      picks.push(pick);
      if (pick === null) continue;
      idleClosesBeforeNote.push(rowsOf("idle-close").length);
      queue.noteIdleClosed?.(pick);
      open = open.filter((candidate) => candidate.agentId !== pick);
    }

    // Then
    expect(rowsOf("config-error")).toEqual([]);
    expect(picks).toEqual(["unranked", "bottom", "top", null]);
    expect(idleClosesBeforeNote).toEqual([0, 1, 2]);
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
