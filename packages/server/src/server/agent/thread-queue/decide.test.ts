import { describe, expect, test } from "vitest";
import {
  SLOT_HOLD_MS,
  STALL_AFTER_MS,
  WAITER_FORGET_MS,
  decideTurnStart,
  emptyMemory,
  pickIdleThreadToClose,
  type ThreadQueueMemory,
  type ThreadQueueMode,
  type ThreadQueueOrder,
  type ThreadQueueSettings,
  type TurnStartDecision,
  type WorkingAgent,
} from "./decide.js";

const NOW = 1_000_000_000;

function settings(mode: ThreadQueueMode, workingCap = 4, idleCap = 10): ThreadQueueSettings {
  return { version: 1, mode, workingCap, idleCap };
}

function order(
  ranks: Record<string, number> = {},
  exemptAgentIds: string[] = [],
): ThreadQueueOrder {
  return { version: 1, writtenAt: new Date(NOW).toISOString(), exemptAgentIds, ranks };
}

function working(...agentIds: string[]): WorkingAgent[] {
  return agentIds.map((agentId) => ({ agentId, awaitingPermission: false }));
}

interface Ask {
  agentId: string;
  mode?: ThreadQueueMode;
  cap?: number;
  ranks?: Record<string, number> | null;
  exempt?: string[];
  working?: WorkingAgent[];
  memory?: ThreadQueueMemory;
  waitingSince?: number;
  now?: number;
}

/** Ask once, as the line would, and return the answer with the memory it leaves behind. */
function ask(input: Ask): TurnStartDecision {
  const now = input.now ?? NOW;
  return decideTurnStart({
    now,
    agentId: input.agentId,
    door: "message",
    waitingSince: input.waitingSince ?? now,
    settings: settings(input.mode ?? "working", input.cap ?? 4),
    order: input.ranks === null ? null : order(input.ranks, input.exempt),
    working: input.working ?? [],
    memory: input.memory ?? emptyMemory(),
  });
}

/** Several agents ask in turn, each ask keeping the memory the previous one left. */
function askInTurn(
  askers: Array<{ agentId: string; waitingSince: number }>,
  base: Omit<Ask, "agentId" | "memory" | "waitingSince">,
): ThreadQueueMemory {
  let memory = emptyMemory();
  for (const asker of askers) memory = ask({ ...base, ...asker, memory }).memory;
  return memory;
}

describe("working cap", () => {
  test("Given 3 of 4 slots working, When an idle agent asks, Then it is let in", () => {
    expect(ask({ agentId: "d", working: working("a", "b", "c") })).toMatchObject({
      allowed: true,
      reason: "admit",
    });
  });

  test("Given 4 of 4 slots working, When an idle agent asks, Then it waits first in line and is recorded as waiting", () => {
    const answer = ask({ agentId: "e", working: working("a", "b", "c", "d") });
    expect(answer).toMatchObject({ allowed: false, reason: "wait", place: 1 });
    expect(answer.memory.waiting.map((entry) => entry.agentId)).toEqual(["e"]);
  });

  test("Given the cap was lowered to 4 while 6 work, When an agent asks, Then it waits first in line", () => {
    const answer = ask({ agentId: "g", working: working("a", "b", "c", "d", "e", "f") });
    expect(answer).toMatchObject({ allowed: false, reason: "wait", place: 1 });
  });

  test("Given the cap was lowered to 4 while 6 work, When they drop to 4 and then 3, Then the waiter is let in only at 3", () => {
    const atFour = ask({ agentId: "g", working: working("a", "b", "c", "d") });
    expect(atFour.allowed).toBe(false);
    const atThree = ask({ agentId: "g", working: working("a", "b", "c"), memory: atFour.memory });
    expect(atThree).toMatchObject({ allowed: true, reason: "admit" });
  });

  test("Given a let-in agent whose turn now shows as working, When another asks, Then the let-in agent takes only one slot", () => {
    const admitted = ask({ agentId: "a", cap: 2 });
    expect(admitted.allowed).toBe(true);
    const next = ask({ agentId: "b", cap: 2, working: working("a"), memory: admitted.memory });
    expect(next).toMatchObject({ allowed: true, reason: "admit" });
  });
});

describe("order", () => {
  test("Given two waiters and one slot frees, When the lower-ranked one asks first, Then the higher-ranked one gets the slot", () => {
    const ranks = { important: 1, minor: 5 };
    const memory = askInTurn(
      [
        { agentId: "minor", waitingSince: NOW - 5_000 },
        { agentId: "important", waitingSince: NOW - 1_000 },
      ],
      { cap: 2, ranks, working: working("w1", "w2") },
    );
    const minor = ask({
      agentId: "minor",
      cap: 2,
      ranks,
      working: working("w1"),
      memory,
      waitingSince: NOW - 5_000,
    });
    expect(minor).toMatchObject({ allowed: false, reason: "wait", place: 2 });
    const important = ask({
      agentId: "important",
      cap: 2,
      ranks,
      working: working("w1"),
      memory: minor.memory,
      waitingSince: NOW - 1_000,
    });
    expect(important).toMatchObject({ allowed: true, reason: "admit" });
  });

  test("Given two waiters with the same rank, When one slot frees, Then the one waiting longer goes first", () => {
    const ranks = { older: 2, newer: 2 };
    const memory = askInTurn(
      [
        { agentId: "newer", waitingSince: NOW - 1_000 },
        { agentId: "older", waitingSince: NOW - 9_000 },
      ],
      { cap: 1, ranks, working: working("w1") },
    );
    const newer = ask({ agentId: "newer", cap: 1, ranks, memory, waitingSince: NOW - 1_000 });
    expect(newer).toMatchObject({ allowed: false, place: 2 });
    const older = ask({
      agentId: "older",
      cap: 1,
      ranks,
      memory: newer.memory,
      waitingSince: NOW - 9_000,
    });
    expect(older).toMatchObject({ allowed: true, reason: "admit" });
  });

  test("Given a ranked and an unranked waiter, When one slot frees, Then the unranked one goes after even though it waited longer", () => {
    const ranks = { ranked: 9 };
    const memory = askInTurn(
      [
        { agentId: "unranked", waitingSince: NOW - 60_000 },
        { agentId: "ranked", waitingSince: NOW - 1_000 },
      ],
      { cap: 1, ranks, working: working("w1") },
    );
    const unranked = ask({
      agentId: "unranked",
      cap: 1,
      ranks,
      memory,
      waitingSince: NOW - 60_000,
    });
    expect(unranked).toMatchObject({ allowed: false, place: 2 });
    const ranked = ask({
      agentId: "ranked",
      cap: 1,
      ranks,
      memory: unranked.memory,
      waitingSince: NOW - 1_000,
    });
    expect(ranked.allowed).toBe(true);
  });

  test("Given no order, When two waiters ask and one slot frees, Then the one waiting longer goes first", () => {
    const memory = askInTurn(
      [
        { agentId: "late", waitingSince: NOW - 1_000 },
        { agentId: "early", waitingSince: NOW - 9_000 },
      ],
      { cap: 1, ranks: null, working: working("w1") },
    );
    const late = ask({ agentId: "late", cap: 1, ranks: null, memory, waitingSince: NOW - 1_000 });
    expect(late).toMatchObject({ allowed: false, place: 2 });
    const early = ask({
      agentId: "early",
      cap: 1,
      ranks: null,
      memory: late.memory,
      waitingSince: NOW - 9_000,
    });
    expect(early.allowed).toBe(true);
  });

  test("Given a waiter that stopped asking more than 10 seconds ago, When another asks at a free slot, Then the gone waiter no longer blocks it", () => {
    const ranks = { gone: 1, here: 2 };
    const gone = ask({ agentId: "gone", cap: 1, ranks, working: working("w1") });
    expect(gone.allowed).toBe(false);
    const later = NOW + WAITER_FORGET_MS + 1;
    const here = ask({ agentId: "here", cap: 1, ranks, memory: gone.memory, now: later });
    expect(here).toMatchObject({ allowed: true, reason: "admit" });
  });
});

describe("always-allowed agents", () => {
  test("Given 4 of 4 working, When the always-allowed agent asks, Then it is let in", () => {
    const answer = ask({ agentId: "cos", exempt: ["cos"], working: working("a", "b", "c", "d") });
    expect(answer).toMatchObject({ allowed: true, reason: "exempt" });
  });

  test("Given more agents working than the cap, When the always-allowed agent asks, Then it is still let in", () => {
    const answer = ask({
      agentId: "cos",
      cap: 1,
      exempt: ["cos"],
      working: working("a", "b", "c"),
    });
    expect(answer.allowed).toBe(true);
  });
});

describe("modes", () => {
  test("Given mode off and a full line, When an agent asks, Then it is let in and nothing is recorded", () => {
    const answer = ask({ agentId: "e", mode: "off", working: working("a", "b", "c", "d") });
    expect(answer).toMatchObject({ allowed: true, reason: "off" });
    expect(answer.memory).toEqual(emptyMemory());
  });

  test("Given mode shadow and a full line, When an agent asks, Then it is let in but the answer says it would have waited", () => {
    const answer = ask({ agentId: "e", mode: "shadow", working: working("a", "b", "c", "d") });
    expect(answer).toMatchObject({ allowed: true, reason: "wait", place: 1 });
  });

  test.each(["working", "both"] as const)(
    "Given mode %s and a full line, When an agent asks, Then it is held",
    (mode) => {
      const answer = ask({ agentId: "e", mode, working: working("a", "b", "c", "d") });
      expect(answer).toMatchObject({ allowed: false, reason: "wait" });
    },
  );
});

describe("stall valve", () => {
  const start = NOW - STALL_AFTER_MS;

  test("Given the first in line waited 10 minutes and nobody was let in for 10 minutes, When it asks, Then it is let in over the cap", () => {
    const first = ask({
      agentId: "stuck",
      cap: 1,
      working: working("w1"),
      now: start,
      waitingSince: start,
    });
    expect(first.allowed).toBe(false);
    const memory = { ...first.memory, lastAdmitAt: start };
    const again = ask({
      agentId: "stuck",
      cap: 1,
      working: working("w1"),
      memory,
      waitingSince: start,
    });
    expect(again).toMatchObject({ allowed: true, reason: "stall-admit" });
  });

  test("Given a stalled line, When the second in line asks, Then it still waits", () => {
    const ranks = { first: 1, second: 2 };
    const memory = askInTurn(
      [
        { agentId: "first", waitingSince: start },
        { agentId: "second", waitingSince: start },
      ],
      { cap: 1, ranks, working: working("w1"), now: start },
    );
    const second = ask({
      agentId: "second",
      cap: 1,
      ranks,
      working: working("w1"),
      memory: { ...memory, lastAdmitAt: start },
      waitingSince: start,
    });
    expect(second).toMatchObject({ allowed: false, reason: "wait", place: 2 });
  });

  test("Given someone was let in 5 minutes ago, When the first in line has waited 10 minutes, Then the valve does not fire", () => {
    const first = ask({
      agentId: "stuck",
      cap: 1,
      working: working("w1"),
      now: start,
      waitingSince: start,
    });
    const memory = { ...first.memory, lastAdmitAt: NOW - 5 * 60_000 };
    const again = ask({
      agentId: "stuck",
      cap: 1,
      working: working("w1"),
      memory,
      waitingSince: start,
    });
    expect(again).toMatchObject({ allowed: false, reason: "wait" });
  });

  test("Given mode shadow and a stalled line, When the first in line asks, Then the answer says the valve would fire", () => {
    const base = {
      agentId: "stuck",
      mode: "shadow" as const,
      cap: 1,
      working: working("w1"),
      waitingSince: start,
    };
    const first = ask({ ...base, now: start });
    const again = ask({ ...base, memory: { ...first.memory, lastAdmitAt: start } });
    expect(again).toMatchObject({ allowed: true, reason: "stall-admit" });
  });
});

describe("slot hold", () => {
  test("Given an agent asks twice before its turn shows as working, When the second ask comes, Then it is yes and takes no second slot", () => {
    const once = ask({ agentId: "a", cap: 2 });
    const twice = ask({ agentId: "a", cap: 2, memory: once.memory });
    expect(twice).toMatchObject({ allowed: true, reason: "already-admitted" });
    expect(twice.memory.admitted.filter((entry) => entry.agentId === "a")).toHaveLength(1);
    expect(ask({ agentId: "b", cap: 2, memory: twice.memory })).toMatchObject({
      allowed: true,
      reason: "admit",
    });
  });

  test("Given a let-in agent whose turn never shows as working, When under 120 seconds pass, Then its slot is still held", () => {
    const admitted = ask({ agentId: "a", cap: 1 });
    const blocked = ask({
      agentId: "b",
      cap: 1,
      memory: admitted.memory,
      now: NOW + SLOT_HOLD_MS - 1_000,
    });
    expect(blocked.allowed).toBe(false);
  });

  test("Slot never returned: Given a let-in agent whose delivery was cancelled, When 120 seconds pass, Then its slot comes back to the line", () => {
    const admitted = ask({ agentId: "cancelled", cap: 1 });
    expect(admitted.allowed).toBe(true);
    const later = NOW + SLOT_HOLD_MS + 1;
    const next = ask({ agentId: "next", cap: 1, memory: admitted.memory, now: later });
    expect(next).toMatchObject({ allowed: true, reason: "admit" });
    expect(next.memory.admitted.map((entry) => entry.agentId)).toEqual(["next"]);
  });

  test("Given an agent stopped at a permission prompt, When another agent asks at the cap, Then the permission wait frees its slot", () => {
    const answer = ask({
      agentId: "b",
      cap: 1,
      working: [{ agentId: "a", awaitingPermission: true }],
    });
    expect(answer).toMatchObject({ allowed: true, reason: "admit" });
  });
});

describe("picking the idle thread to close", () => {
  const idle = (agentId: string, idleSince: number) => ({ agentId, idleSince });

  test("Given no more idle threads than the cap, When asked, Then nothing is picked", () => {
    expect(
      pickIdleThreadToClose({
        idleCap: 2,
        order: order(),
        candidates: [idle("a", 1), idle("b", 2)],
      }),
    ).toBeNull();
  });

  test("Given one idle thread over the cap, When asked, Then the lowest-ranked one is picked", () => {
    const candidates = [idle("top", 1), idle("bottom", 3), idle("middle", 2)];
    expect(
      pickIdleThreadToClose({
        idleCap: 2,
        order: order({ top: 1, middle: 2, bottom: 3 }),
        candidates,
      }),
    ).toBe("bottom");
  });

  test("Given an unranked idle thread, When one is over the cap, Then the unranked one is picked first", () => {
    const candidates = [idle("ranked", 1), idle("unranked", 5)];
    expect(pickIdleThreadToClose({ idleCap: 1, order: order({ ranked: 9 }), candidates })).toBe(
      "unranked",
    );
  });

  test("Given two lowest-ranked threads, When one is over the cap, Then the one idle longest is picked", () => {
    const candidates = [idle("recent", 500), idle("stale", 100), idle("top", 1)];
    expect(
      pickIdleThreadToClose({
        idleCap: 2,
        order: order({ recent: 3, stale: 3, top: 1 }),
        candidates,
      }),
    ).toBe("stale");
  });
});
