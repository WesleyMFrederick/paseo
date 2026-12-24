import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../../database/index.js";
import type { AgentPromptInput } from "../agent-sdk-types.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  createSqliteAgentMessageQueueStore,
  type AgentMessageQueueStore,
} from "./index.js";
import type { WorkingAgent } from "../thread-queue/decide.js";
import { createThreadQueue, describeHeldTurn } from "../thread-queue/index.js";

/** The door a turn start comes through, as agent/thread-queue/decide.ts names it. */
type Door =
  | "message"
  | "first-prompt"
  | "user"
  | "exempt"
  | "schedule"
  | "permission-resume"
  | "unknown";

/** The optional thread-queue inputs of the message line. */
interface ThreadQueueDeps {
  requestTurnStart?(recipientId: string, door: Door, waitingSince: number): boolean;
  /** A start the rule was not asked about: the USER's own queued message. */
  noteUnaskedStart?(recipientId: string, event: "direct" | "ungated", door: Door): void;
  onDiscard?(recipientId: string, messageIds: string[]): void;
}

type LineDeps = Parameters<typeof createAgentMessageDelivery>[0] & ThreadQueueDeps;

interface Ask {
  recipientId: string;
  door: Door;
  waitingSince: number;
}

function createClock() {
  let now = 0;
  const jobs = new Map<() => void, number>();
  return {
    schedule(delayMs: number, callback: () => void) {
      jobs.set(callback, now + delayMs);
      return () => {
        jobs.delete(callback);
      };
    },
    advance(ms: number) {
      now += ms;
      for (const [callback, deadline] of jobs) {
        if (deadline > now) continue;
        jobs.delete(callback);
        callback();
      }
    },
  };
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
};

/**
 * One idle recipient behind the message line, observed the way the daemon wires it, with a fake
 * thread-queue rule that answers `allow`.
 */
function createRecipient(
  options: {
    running?: boolean;
    /** Absent: the line gets no rule at all, as today. */
    withRule?: boolean;
    store?: AgentMessageQueueStore;
    /** The manager refuses an admitted dispatch with this error; undefined lets it through. */
    refuse?: () => Error | undefined;
  } = {},
) {
  const clock = createClock();
  const store = options.store ?? createMemoryAgentMessageQueueStore();
  const asks: Ask[] = [];
  const sent: Array<readonly string[]> = [];
  const discards: Array<{ recipientId: string; messageIds: string[] }> = [];
  const errors: unknown[] = [];
  const withdrawn: string[] = [];
  const settleListeners = new Set<(recipientId: string) => void>();
  let running = options.running ?? false;
  let allow = false;
  const deps: LineDeps = {
    store,
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      const refusal = options.refuse?.();
      if (refusal) throw refusal;
      sent.push(request.messageIds);
      running = true;
      return "turn_started";
    },
    onError: (error) => {
      errors.push(error);
    },
    onDiscard: (recipientId, messageIds) => {
      discards.push({ recipientId, messageIds: [...messageIds] });
    },
  };
  if (options.withRule !== false)
    deps.requestTurnStart = (recipientId, door, waitingSince) => {
      asks.push({ recipientId, door, waitingSince });
      return allow;
    };
  const delivery = createAgentMessageDelivery(deps);
  delivery.onWithdrawn(({ id }) => {
    withdrawn.push(id);
  });
  onTestFinished(() => delivery.close());
  return {
    clock,
    delivery,
    store,
    asks,
    sent,
    discards,
    errors,
    withdrawn,
    ids: () => sent.flatMap((ids) => ids),
    allow(answer: boolean) {
      allow = answer;
    },
    send(activeTurnBehavior: "queue" | "steer" | "interrupt", messageId: string) {
      return delivery.enqueue({
        recipientId: "recipient",
        source: { kind: "agent-message", agentId: "sender" },
        messageId,
        text: messageId,
        activeTurnBehavior,
      });
    },
    /** A person's direct prompt that starts a turn. Returns what the provider was given. */
    async person(prompt: string) {
      const prompts: AgentPromptInput[] = [];
      await delivery.sendDirect(
        { recipientId: "recipient", prompt, messageId: prompt },
        async (joined) => {
          prompts.push(joined.prompt);
          running = true;
          return { disposition: "turn_started" as const, started: Promise.resolve() };
        },
      );
      await settle();
      return prompts;
    },
    async queued() {
      return (await delivery.list("recipient")).items.map(({ id }) => id);
    },
    async endTurn() {
      running = false;
      for (const listener of settleListeners) listener("recipient");
      await settle();
    },
    async tick(ms = 2000) {
      clock.advance(ms);
      await settle();
    },
  };
}

/** Tracks whether a receipt settled, without awaiting it. */
function track(dispatched: Promise<unknown>) {
  const state: { status: "pending" | "resolved" | "rejected"; value?: unknown } = {
    status: "pending",
  };
  void dispatched.then(
    (value) => {
      state.status = "resolved";
      state.value = value;
      return undefined;
    },
    (error: unknown) => {
      state.status = "rejected";
      state.value = error;
      return undefined;
    },
  );
  return state;
}

test("Given an idle recipient and a rule that says no, When the quiet window closes, Then the message stays queued and is delivered on the next poll after the rule says yes", async () => {
  const line = createRecipient();
  const receipt = await line.send("queue", "report");
  const outcome = track(receipt.dispatched);

  await line.tick();
  await line.tick();
  expect(line.asks.length).toBeGreaterThan(0);
  expect(line.sent).toEqual([]);
  expect(await line.queued()).toEqual(["report"]);
  expect(outcome.status).toBe("pending");

  line.allow(true);
  await line.tick();
  expect(line.sent).toEqual([["report"]]);
  expect(outcome).toEqual({ status: "resolved", value: "turn_started" });
  expect(await line.queued()).toEqual([]);
  expect(line.errors).toEqual([]);
});

test("Given two queued messages, When the line asks the rule, Then it names the message door and the oldest message's saved enqueue time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const line = createRecipient();
  vi.setSystemTime(new Date("2026-12-16T10:00:00.000Z"));
  await line.send("queue", "older");
  vi.setSystemTime(new Date("2026-12-16T10:00:01.000Z"));
  await line.send("queue", "newer");
  const saved = (await line.delivery.list("recipient")).items;
  const oldest = Math.min(...saved.map((item) => Date.parse(item.enqueuedAt)));
  expect(oldest).toBe(Date.parse("2026-12-16T10:00:00.000Z"));

  await line.tick();

  expect(line.asks.length).toBeGreaterThan(0);
  for (const ask of line.asks)
    expect(ask).toEqual({ recipientId: "recipient", door: "message", waitingSince: oldest });
});

test("Given a recipient with a running turn, When messages wait for the turn to end, Then the rule is asked only once the recipient is idle", async () => {
  const line = createRecipient({ running: true });
  line.allow(true);
  await line.send("queue", "report");

  await line.tick();
  await line.tick();
  expect(line.asks).toEqual([]);
  expect(line.sent).toEqual([]);

  await line.endTurn();
  await line.tick();
  expect(line.asks.map(({ door }) => door)).toContain("message");
  expect(line.sent).toEqual([["report"]]);
});

test.each(["steer", "interrupt"] as const)(
  "Lost prompt: Given a held %s to an idle recipient the rule says no to, When the rule later says yes, Then the prompt is still delivered later and never discarded",
  async (behavior) => {
    const line = createRecipient();
    const receipt = await line.send(behavior, "urgent");
    const outcome = track(receipt.dispatched);
    await settle();

    await line.tick();
    await line.tick();
    expect(line.asks.length).toBeGreaterThan(0);
    expect(line.sent).toEqual([]);
    expect(await line.queued()).toEqual(["urgent"]);
    expect(outcome.status).toBe("pending");
    expect(line.discards).toEqual([]);
    expect(line.withdrawn).toEqual([]);

    line.allow(true);
    await line.tick();
    expect(line.sent).toEqual([["urgent"]]);
    expect(outcome).toEqual({ status: "resolved", value: "turn_started" });
    expect(await line.queued()).toEqual([]);
    expect(line.errors).toEqual([]);
  },
);

test("Given an ordinary message and then an interrupt queued for an idle recipient the rule says no to, When the rule says yes, Then both go out once, in admission order, with no error", async () => {
  const line = createRecipient();
  const first = track((await line.send("queue", "ordinary")).dispatched);
  const second = track((await line.send("interrupt", "urgent")).dispatched);
  await settle();

  for (let poll = 0; poll < 3; poll++) await line.tick();
  expect(line.sent).toEqual([]);
  expect(await line.queued()).toEqual(["ordinary", "urgent"]);
  expect([first.status, second.status]).toEqual(["pending", "pending"]);
  expect(line.errors).toEqual([]);

  line.allow(true);
  await line.tick();
  await line.tick();
  await line.tick();
  expect(line.ids()).toEqual(["ordinary", "urgent"]);
  expect(first.status).toBe("resolved");
  expect(second.status).toBe("resolved");
  expect(await line.queued()).toEqual([]);
  expect(line.errors).toEqual([]);
  expect(line.discards).toEqual([]);
});

test('False closed notice: Given a recipient held by the rule, When its parent waits on the queued message, Then the parent gets no "was closed" notice', async () => {
  const line = createRecipient();
  const receipt = await line.send("queue", "prompt");
  const outcome = track(receipt.dispatched);
  let waitEnded = false;
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  void line.delivery.waitForDispatch("recipient", controller.signal).then(
    () => {
      waitEnded = true;
      return undefined;
    },
    () => undefined,
  );

  for (let poll = 0; poll < 3; poll++) await line.tick();
  // A hold by the rule is not a Stop: the queue is not held, it is still pending, nothing failed.
  expect(line.sent).toEqual([]);
  expect(await line.delivery.list("recipient")).toMatchObject({ held: false });
  expect(line.delivery.hasPending("recipient")).toBe(true);
  expect(waitEnded).toBe(false);
  expect(outcome.status).toBe("pending");
  expect(line.errors).toEqual([]);
  expect(line.withdrawn).toEqual([]);
  expect(line.discards).toEqual([]);

  line.allow(true);
  await line.tick();
  expect(line.sent).toEqual([["prompt"]]);
  expect(outcome.status).toBe("resolved");
  expect(waitEnded).toBe(true);
});

test("Given messages held by the rule, When a person sends a direct prompt, Then the prompt runs alone and the held messages are delivered once afterwards", async () => {
  const line = createRecipient();
  const held = track((await line.send("queue", "report")).dispatched);
  await line.tick();
  expect(line.sent).toEqual([]);

  expect(await line.person("person")).toEqual(["person"]);
  expect(line.sent).toEqual([]);
  expect(held.status).toBe("pending");
  expect(await line.queued()).toEqual(["report"]);

  line.allow(true);
  await line.endTurn();
  await line.tick();
  expect(line.sent).toEqual([["report"]]);
  expect(held).toEqual({ status: "resolved", value: "turn_started" });
  expect(await line.queued()).toEqual([]);

  await line.endTurn();
  await line.tick();
  expect(line.sent).toEqual([["report"]]);
  expect(line.discards).toEqual([]);
  expect(line.errors).toEqual([]);
});

test("Given a dispatch that throws a plain error, When the batch fails, Then it stays queued and held, onError reports it, and it is delivered once after the next user prompt", async () => {
  const failure = new Error("provider exploded");
  const refusals = [failure];
  const line = createRecipient({ refuse: () => refusals.shift() });
  line.allow(true);
  const first = track((await line.send("queue", "a")).dispatched);
  const second = track((await line.send("queue", "b")).dispatched);

  await line.tick();

  expect(line.errors).toEqual([failure]);
  expect(line.discards).toEqual([]);
  expect([first.status, second.status]).toEqual(["pending", "pending"]);
  expect(await line.queued()).toEqual(["a", "b"]);
  expect(await line.delivery.list("recipient")).toMatchObject({ held: true });

  // Held: the provider would accept now, but no poll sends the batch again.
  for (let poll = 0; poll < 3; poll++) await line.tick();
  expect(line.sent).toEqual([]);
  expect(await line.queued()).toEqual(["a", "b"]);

  expect(await line.person("person")).toEqual(["person"]);
  expect(line.sent).toEqual([]);
  await line.endTurn();
  await line.tick();
  expect(line.sent).toEqual([["a", "b"]]);
  expect(first).toEqual({ status: "resolved", value: "turn_started" });
  expect(second).toEqual({ status: "resolved", value: "turn_started" });
  expect(await line.queued()).toEqual([]);

  await line.endTurn();
  await line.tick();
  expect(line.sent).toEqual([["a", "b"]]);
  expect(line.discards).toEqual([]);
  expect(line.errors).toEqual([failure]);
});

test("Given no thread-queue rule, When messages reach an idle recipient, Then the line delivers as it does today", async () => {
  const line = createRecipient({ withRule: false });
  const queued = track((await line.send("queue", "report")).dispatched);
  await line.tick();
  expect(line.sent).toEqual([["report"]]);
  expect(queued.status).toBe("resolved");

  await line.endTurn();
  const urgent = track((await line.send("steer", "steer")).dispatched);
  await settle();
  expect(line.sent).toEqual([["report"], ["steer"]]);
  expect(urgent.status).toBe("resolved");
  expect(line.discards).toEqual([]);
});

/** One daemon over the queue database in `paseoHome`, with a fake rule. Open another to restart it. */
function openDaemon(paseoHome: string) {
  const database = openDaemonDatabase({
    path: join(paseoHome, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
  onTestFinished(() => database.close());
  const store = createSqliteAgentMessageQueueStore(database);
  const timers = new Set<() => void>();
  const asks: Ask[] = [];
  const sent: Array<readonly string[]> = [];
  let allow = false;
  const deps: LineDeps = {
    store,
    paseoHome,
    schedule: (_delayMs, callback) => {
      timers.add(callback);
      return () => timers.delete(callback);
    },
    isRunning: () => false,
    recipientStatus: async () => "active",
    readHistory: async () => [],
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      sent.push(request.messageIds);
      return "turn_started";
    },
    onError: () => undefined,
    requestTurnStart: (recipientId, door, waitingSince) => {
      asks.push({ recipientId, door, waitingSince });
      return allow;
    },
  };
  const delivery = createAgentMessageDelivery(deps);
  /**
   * Queue writes finish on the event loop, outside any promise the line exposes, so a short
   * real wait is needed; the restart tests in durability.test.ts wait for them the same way.
   */
  const flush = async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 2));
  };
  return {
    delivery,
    store,
    asks,
    sent,
    allow(answer: boolean) {
      allow = answer;
    },
    flush,
    async tick() {
      const due = Array.from(timers);
      timers.clear();
      for (const callback of due) callback();
      await flush();
    },
  };
}

test("Given messages held by the rule, When the daemon restarts, Then they are still saved, keep their wait start, and all go out once the rule says yes", async () => {
  const home = await createTempDir("paseo-thread-queue-line-");
  const peer = { kind: "agent-message" as const, agentId: "worker" };

  const first = openDaemon(home);
  await first.delivery.enqueue({ recipientId: "parent", messageId: "a", source: peer, text: "a" });
  await first.delivery.enqueue({ recipientId: "parent", messageId: "b", source: peer, text: "b" });
  await first.tick();
  await first.tick();
  expect(first.sent).toEqual([]);
  const before = await first.store.listByRecipient("parent");
  expect(before.map(({ id }) => id)).toEqual(["a", "b"]);
  const waitStart = Math.min(...before.map(({ enqueuedAt }) => Date.parse(enqueuedAt)));
  await first.delivery.close();

  const second = openDaemon(home);
  await second.delivery.start();
  await second.flush();
  await second.tick();
  expect(second.sent).toEqual([]);
  expect((await second.store.listByRecipient("parent")).map(({ id }) => id)).toEqual(["a", "b"]);
  expect(second.asks.length).toBeGreaterThan(0);
  expect(second.asks.every((ask) => ask.waitingSince === waitStart)).toBe(true);

  second.allow(true);
  await second.tick();
  expect(second.sent.flatMap((ids) => ids)).toEqual(["a", "b"]);
  expect(await second.store.listByRecipient("parent")).toEqual([]);
  await second.delivery.close();
});

// The early ask (plan: "How the place is known before the result goes back"): `enqueue` asks the
// real rule once after the message is saved, so the receipt names the place before the sender has
// its answer, and the later delivery takes no second slot.
test("Given an idle recipient and a working cap full with another thread, When an agent sends to it, Then the receipt names place 1 before the clock moves, and once a slot frees it is delivered once with one wait and one admit row", async () => {
  // Given
  const dir = await createTempDir("delivery-thread-queue-real-");
  await writeFile(
    join(dir, "settings.json"),
    JSON.stringify({ version: 1, mode: "working", workingCap: 1, idleCap: 10 }),
  );
  let working: WorkingAgent[] = [{ agentId: "busy-elsewhere", awaitingPermission: false }];
  const threadQueue = createThreadQueue({
    dir,
    now: () => Date.now(),
    workingAgents: () => working,
  });
  const clock = createClock();
  const sent: Array<readonly string[]> = [];
  const settleListeners = new Set<(recipientId: string) => void>();
  let running = false;
  const delivery = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      sent.push(request.messageIds);
      running = true;
      return "turn_started";
    },
    // Wired as websocket-server.ts wires the daemon's rule.
    requestTurnStart: (recipientId, door, waitingSince) =>
      threadQueue.requestTurnStart(recipientId, door, waitingSince),
    onDiscard: (recipientId, messageIds) => threadQueue.noteDiscard(recipientId, messageIds),
    // New input: the held sentence for a recipient waiting in line, built as paseo-tools builds it.
    heldNotice: (recipientId: string) => {
      const place = threadQueue.placeInLine(recipientId);
      const status = threadQueue.status();
      return place !== null && status ? describeHeldTurn({ ...status, place }) : undefined;
    },
  });
  onTestFinished(() => delivery.close());
  const rowsFor = async (event: string) => {
    const text = await readFile(join(dir, "decisions.jsonl"), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.event === event && row.agentId === "recipient");
  };

  // When
  const receipt = await delivery.enqueue({
    recipientId: "recipient",
    source: { kind: "agent-message", agentId: "sender" },
    messageId: "report",
    text: "report",
    activeTurnBehavior: "queue",
  });

  // Then: before the clock advances
  expect(receipt.guidance).toContain(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
  expect(receipt.heldNotice).toBe(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
  expect(await rowsFor("wait")).toHaveLength(1);
  expect(sent).toEqual([]);

  // When: a slot frees
  working = [];
  clock.advance(2000);
  await settle();
  clock.advance(2000);
  await settle();

  // Then
  expect(sent).toEqual([["report"]]);
  expect(await rowsFor("wait")).toHaveLength(1);
  expect(await rowsFor("admit")).toHaveLength(1);
  expect(threadQueue.placeInLine("recipient")).toBeNull();
});

// Rows 4 and 8 over the real rule. The working cap is 1 and another thread fills it. The test
// plays the daemon's agent-state subscription: a dispatch marks the recipient working, `endTurn`
// marks it idle. Date is faked so wait times are exact.
const CAPPED_START = Date.parse("2026-12-16T12:00:00.000Z");

async function createCappedLine(options: { running?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CAPPED_START);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const dir = await createTempDir("delivery-thread-queue-capped-");
  const writeSettings = (mode: "off" | "shadow" | "working" | "both") =>
    writeFile(
      join(dir, "settings.json"),
      JSON.stringify({ version: 1, mode, workingCap: 1, idleCap: 10 }),
    );
  await writeSettings("working");
  const busyElsewhere: WorkingAgent = { agentId: "busy-elsewhere", awaitingPermission: false };
  let running = options.running ?? false;
  const threadQueue = createThreadQueue({
    dir,
    now: () => Date.now(),
    workingAgents: () =>
      running
        ? [busyElsewhere, { agentId: "recipient", awaitingPermission: false }]
        : [busyElsewhere],
  });
  if (running)
    threadQueue.noteAgentState("recipient", { working: true, awaitingPermission: false });
  const clock = createClock();
  const sent: Array<readonly string[]> = [];
  const discards: string[][] = [];
  const settleListeners = new Set<(recipientId: string) => void>();
  const deps: LineDeps = {
    store: createMemoryAgentMessageQueueStore(),
    schedule: clock.schedule,
    isRunning: () => running,
    canSteer: () => true,
    subscribe: (listener) => {
      settleListeners.add(listener);
      return () => settleListeners.delete(listener);
    },
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      sent.push(request.messageIds);
      running = true;
      threadQueue.noteAgentState("recipient", { working: true, awaitingPermission: false });
      return "turn_started";
    },
    onError: () => undefined,
    // Wired as websocket-server.ts wires the daemon's rule.
    requestTurnStart: (recipientId, door, waitingSince) =>
      threadQueue.requestTurnStart(recipientId, door, waitingSince),
    noteUnaskedStart: (recipientId, event, door) =>
      threadQueue.noteUnaskedStart(recipientId, event, door),
    heldNotice: (recipientId: string) => threadQueue.heldNotice(recipientId),
    onDiscard: (_recipientId, messageIds) => {
      discards.push([...messageIds]);
      threadQueue.noteDiscard(_recipientId, messageIds);
    },
  };
  const delivery = createAgentMessageDelivery(deps);
  onTestFinished(() => delivery.close());
  return {
    delivery,
    threadQueue,
    sent,
    discards,
    writeSettings,
    ids: () => sent.flatMap((ids) => ids),
    async rows(event: string) {
      const text = await readFile(join(dir, "decisions.jsonl"), "utf8").catch(() => "");
      return text
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => row.event === event);
    },
    async queued() {
      return (await delivery.list("recipient")).items.map(({ id }) => id);
    },
    sendAgent(messageId: string) {
      return delivery.enqueue({
        recipientId: "recipient",
        source: { kind: "agent-message", agentId: "sender" },
        messageId,
        text: messageId,
      });
    },
    /** A message the USER queues: no source agent. */
    sendUser(messageId: string) {
      return delivery.enqueue({ recipientId: "recipient", messageId, text: messageId });
    },
    async endTurn() {
      running = false;
      threadQueue.noteAgentState("recipient", { working: false, awaitingPermission: false });
      for (const listener of settleListeners) listener("recipient");
      await settle();
    },
    /** One 2-second poll of the line, with the wall clock moving with it. */
    async tick() {
      vi.setSystemTime(Date.now() + 2000);
      clock.advance(2000);
      await settle();
    },
  };
}

test("Given a working cap full with another thread, When the USER queues a message for an idle agent, Then it is delivered at once without asking the cap and its start is logged as the USER's own", async () => {
  // Given
  const line = await createCappedLine();

  // When
  const receipt = await line.sendUser("typed");
  await settle();

  // Then
  expect(line.sent).toEqual([["typed"]]);
  expect(receipt.heldNotice).toBeUndefined();
  expect(await line.rows("wait")).toEqual([]);
  expect(await line.rows("admit")).toEqual([]);
  expect(await line.rows("direct")).toEqual([
    expect.objectContaining({ agentId: "recipient", door: "user" }),
  ]);
  expect(line.threadQueue.placeInLine("recipient")).toBeNull();
});

test("Given a recipient with a running turn and a full working cap, When the USER queues a message for it, Then it waits only for that turn to end and is delivered though the cap is still full", async () => {
  // Given
  const line = await createCappedLine({ running: true });

  // When
  await line.sendUser("next");
  await line.tick();
  await line.tick();
  expect(line.sent).toEqual([]);
  await line.endTurn();
  await line.tick();

  // Then
  expect(line.sent).toEqual([["next"]]);
  expect(await line.rows("wait")).toEqual([]);
  expect(await line.rows("direct")).toEqual([
    expect.objectContaining({ agentId: "recipient", door: "user" }),
  ]);
});

test("Given agent messages held by the working cap for an idle recipient, When the USER queues a message for it, Then it starts now as the USER's start with the time waited, leaves the line, and every message goes out once", async () => {
  // Given
  const line = await createCappedLine();
  const held = track((await line.sendAgent("report")).dispatched);
  for (let poll = 0; poll < 4; poll++) await line.tick();
  expect(line.sent).toEqual([]);
  expect(line.threadQueue.placeInLine("recipient")).toBe(1);

  // When
  const typed = track((await line.sendUser("typed")).dispatched);
  await settle();

  // Then
  expect(line.ids()).toEqual(["report", "typed"]);
  expect([held.status, typed.status]).toEqual(["resolved", "resolved"]);
  expect(await line.queued()).toEqual([]);
  expect(line.discards).toEqual([]);
  expect(line.threadQueue.placeInLine("recipient")).toBeNull();
  expect(await line.rows("wait")).toHaveLength(1);
  expect(await line.rows("direct")).toEqual([
    expect.objectContaining({ agentId: "recipient", door: "user", waitedMs: 8_000 }),
  ]);

  // Nothing goes out a second time once the turn ends.
  await line.endTurn();
  await line.tick();
  await line.tick();
  expect(line.ids()).toEqual(["report", "typed"]);
});

test("Given a message held by the working cap, When the mode is set to off, Then within one 2-second poll it is delivered and the change is logged with mode off", async () => {
  // Given
  const line = await createCappedLine();
  const held = track((await line.sendAgent("report")).dispatched);
  await line.tick();
  await line.tick();
  expect(line.sent).toEqual([]);

  // When
  await line.writeSettings("off");
  await line.tick();

  // Then
  expect(line.sent).toEqual([["report"]]);
  expect(held.status).toBe("resolved");
  expect(await line.rows("settings-change")).toEqual([expect.objectContaining({ mode: "off" })]);
});
