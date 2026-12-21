import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
  type AgentMessageQueueStore,
} from "../agent-messages/index.js";
import { sendPromptToAgent } from "../agent-prompt.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type { ThreadQueueMode, WorkingAgent } from "../thread-queue/decide.js";
import { createThreadQueue, describeHeldTurn, type ThreadQueue } from "../thread-queue/index.js";
import { createPaseoToolCatalog } from "../tools/paseo-tools.js";
import { createAgentCommand } from "./create.js";

// The first prompt of an agent made by an agent waits on the message line when the working cap
// is full (plan: "Doors", "First prompt" test row). The USER's own creates never wait.

const logger = createTestLogger();
const START = Date.parse("2026-12-16T12:00:00.000Z");
const BUSY_ELSEWHERE: WorkingAgent = { agentId: "busy-elsewhere", awaitingPermission: false };

function fakeAgentSubscriptions() {
  const subscribe = vi.fn(async () => ({}) as Awaited<ReturnType<AgentSubscriptions["subscribe"]>>);
  const unsubscribe = vi.fn(async () => true);
  const isSubscribed = vi.fn(() => false);
  return {
    agentSubscriptions: {
      subscribe,
      unsubscribe,
      isSubscribed,
    } as unknown as AgentSubscriptions,
    subscribe,
    unsubscribe,
    isSubscribed,
  };
}

/**
 * The daemon's message line over a memory store, wired to the real rule as websocket-server.ts
 * wires it. The test plays the agent-state subscription: a dispatch marks the recipient working.
 */
function realMessageLine(
  threadQueue: ThreadQueue,
  working: WorkingAgent[],
  store: AgentMessageQueueStore = createMemoryAgentMessageQueueStore(),
) {
  const jobs = new Set<() => void>();
  const running = new Set<string>();
  const sent: Array<{ recipientId: string; messageIds: readonly string[] }> = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: (_delayMs, callback) => {
      jobs.add(callback);
      return () => {
        jobs.delete(callback);
      };
    },
    isRunning: (recipientId) => running.has(recipientId),
    canSteer: () => true,
    dispatch: async (request) => {
      if (!request.admit()) throw new Error("The prompt was not admitted");
      sent.push({ recipientId: request.recipientId, messageIds: request.messageIds });
      running.add(request.recipientId);
      working.push({ agentId: request.recipientId, awaitingPermission: false });
      threadQueue.noteAgentState(request.recipientId, { working: true, awaitingPermission: false });
      return "turn_started";
    },
    onError: () => undefined,
    requestTurnStart: (recipientId, door, waitingSince) =>
      threadQueue.requestTurnStart(recipientId, door, waitingSince),
    heldNotice: (recipientId) => threadQueue.heldNotice(recipientId),
    onDiscard: (recipientId, messageIds) => threadQueue.noteDiscard(recipientId, messageIds),
  });
  return {
    delivery,
    sent,
    /** Every due timer fires once: one poll of the line. */
    async poll() {
      const due = Array.from(jobs);
      jobs.clear();
      for (const callback of due) callback();
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    },
    close: () => delivery.close(),
  };
}

function decisionRows(queueDir: string): Array<Record<string, unknown>> {
  const file = join(queueDir, "decisions.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function setup(options: {
  mode: ThreadQueueMode;
  workingCap: number;
  working: WorkingAgent[];
}) {
  const workdir = createTempDirSync("create-thread-queue-test-");
  const queueDir = join(workdir, "thread-queue");
  mkdirSync(queueDir);
  writeFileSync(
    join(queueDir, "settings.json"),
    JSON.stringify({ version: 1, mode: options.mode, workingCap: options.workingCap, idleCap: 10 }),
  );
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const agentManager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });
  const threadQueue = createThreadQueue({
    dir: queueDir,
    now: () => START,
    workingAgents: () => options.working,
  });
  const store = createMemoryAgentMessageQueueStore();
  const enqueue = vi.spyOn(store, "enqueue");
  const line = realMessageLine(threadQueue, options.working, store);
  const subscriptions = fakeAgentSubscriptions();
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const dependencies = {
    agentManager,
    agentStorage: storage,
    logger,
    paseoHome: workdir,
    providerSnapshotManager,
    agentSubscriptions: subscriptions.agentSubscriptions,
    agentMessages: line.delivery,
    threadQueue,
  };

  // The creator: an agent made by the USER with no first prompt, so it never runs.
  const { snapshot: parent } = await createAgentCommand(dependencies, {
    kind: "session",
    config: { provider: "codex", cwd: workdir },
    workspaceId: "ws-parent",
    background: false,
    labels: {},
    provisionalTitle: null,
    firstAgentContext: { attachments: [] },
  });
  const streamAgent = vi.spyOn(agentManager, "streamAgent");

  return {
    workdir,
    queueDir,
    threadQueue,
    working: options.working,
    agentManager,
    dependencies,
    parent,
    line,
    enqueue,
    subscriptions,
    streamAgent,
    startedFor: (agentId: string) => streamAgent.mock.calls.some(([id]) => id === agentId),
    cleanup: async () => {
      await line.close();
      agentManager.prepareForShutdown();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await storage.flush();
      removeTempDirSync(workdir);
    },
  };
}

test("Given a free working slot, When an agent creates a child with a first prompt, Then the prompt starts now and is not held", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [] });
  try {
    // When
    const result = await createAgentCommand(s.dependencies, {
      kind: "mcp",
      provider: "codex",
      cwd: s.workdir,
      workspaceId: "ws-child",
      title: "child",
      initialPrompt: "Say done.",
      subscribe: false,
      callerAgentId: s.parent.id,
    });

    // Then
    expect(result.initialPromptStarted).toBe(true);
    expect(result.initialPromptHeld).toBe(false);
    expect(s.startedFor(result.snapshot.id)).toBe(true);
    expect(s.enqueue).not.toHaveBeenCalled();
  } finally {
    await s.cleanup();
  }
});

test("Given the working cap is full, When an agent creates a child with a first prompt, Then the child exists and its prompt waits on the message line without starting", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    // When
    const result = await createAgentCommand(s.dependencies, {
      kind: "mcp",
      provider: "codex",
      cwd: s.workdir,
      workspaceId: "ws-child",
      title: "child",
      initialPrompt: "Write the release notes for 1.4.",
      subscribe: false,
      callerAgentId: s.parent.id,
    });

    // Then
    const childId = result.snapshot.id;
    expect(s.agentManager.getAgent(childId)).not.toBeNull();
    expect(result.initialPromptStarted).toBe(false);
    expect(result.initialPromptHeld).toBe(true);
    expect(result.initialPromptError).toBeNull();
    expect(s.startedFor(childId)).toBe(false);
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    expect(s.enqueue.mock.calls[0]?.[0]).toMatchObject({
      recipientId: childId,
      source: { kind: "agent-message", agentId: s.parent.id },
    });
    expect(s.enqueue.mock.calls[0]?.[0].text).toContain("Write the release notes for 1.4.");
    await expect
      .poll(() => decisionRows(s.queueDir), { timeout: 10_000 })
      .toContainEqual(
        expect.objectContaining({ event: "wait", agentId: childId, door: "first-prompt" }),
      );
  } finally {
    await s.cleanup();
  }
});

test("Given the working cap is full, When an agent's `paseo run` creates an agent with a first prompt, Then that prompt is held on the message line too", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    // When
    const result = await createAgentCommand(s.dependencies, {
      kind: "session",
      config: { provider: "codex", cwd: s.workdir },
      workspaceId: "ws-child",
      background: false,
      initialPrompt: "Run the migration check.",
      source: { kind: "agent-message", agentId: s.parent.id },
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    });

    // Then
    expect(result.initialPromptStarted).toBe(false);
    expect(result.initialPromptHeld).toBe(true);
    expect(s.startedFor(result.snapshot.id)).toBe(false);
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    expect(s.enqueue.mock.calls[0]?.[0].recipientId).toBe(result.snapshot.id);
    expect(s.enqueue.mock.calls[0]?.[0].text).toContain("Run the migration check.");
  } finally {
    await s.cleanup();
  }
});

test("Given a held first prompt with subscribe true, When the message line delivers it, Then the creator's subscription stays active and is not unsubscribed", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    const result = await createAgentCommand(s.dependencies, {
      kind: "mcp",
      provider: "codex",
      cwd: s.workdir,
      workspaceId: "ws-child",
      title: "child",
      initialPrompt: "Say done.",
      subscribe: true,
      callerAgentId: s.parent.id,
    });
    expect(result.initialPromptHeld).toBe(true);
    expect(s.subscriptions.subscribe).toHaveBeenCalledTimes(1);
    expect(s.subscriptions.unsubscribe).not.toHaveBeenCalled();

    // When
    s.working.splice(0, s.working.length);
    await s.line.poll();

    // Then
    await expect.poll(() => s.line.sent.length, { timeout: 10_000 }).toBe(1);
    expect(s.subscriptions.unsubscribe).not.toHaveBeenCalled();
    expect(s.subscriptions.subscribe).toHaveBeenCalledTimes(1);
  } finally {
    await s.cleanup();
  }
});

test.each([
  ["an output schema", { outputSchema: { type: "object", properties: {} } }],
  ["images", { images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }] }],
] as const)(
  "Given the working cap is full, When an agent's first prompt carries %s, Then it starts at once and is logged ungated",
  async (_label, extra) => {
    // Given
    const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
    try {
      // When
      const result = await createAgentCommand(s.dependencies, {
        kind: "session",
        config: { provider: "codex", cwd: s.workdir },
        workspaceId: "ws-child",
        background: false,
        initialPrompt: "Summarise the diff.",
        source: { kind: "agent-message", agentId: s.parent.id },
        labels: {},
        provisionalTitle: null,
        firstAgentContext: { attachments: [] },
        ...extra,
      });

      // Then
      expect(result.initialPromptStarted).toBe(true);
      expect(result.initialPromptHeld).toBe(false);
      expect(s.startedFor(result.snapshot.id)).toBe(true);
      expect(s.enqueue).not.toHaveBeenCalled();
      await expect
        .poll(() => decisionRows(s.queueDir), { timeout: 10_000 })
        .toContainEqual(
          expect.objectContaining({
            event: "ungated",
            agentId: result.snapshot.id,
            door: "first-prompt",
          }),
        );
    } finally {
      await s.cleanup();
    }
  },
);

test("Given the working cap is full, When the USER creates an agent with a first prompt, Then it starts at once and never waits", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    // When
    const result = await createAgentCommand(s.dependencies, {
      kind: "session",
      config: { provider: "codex", cwd: s.workdir },
      workspaceId: "ws-user",
      background: false,
      initialPrompt: "Fix the login bug.",
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    });

    // Then
    expect(result.initialPromptStarted).toBe(true);
    expect(result.initialPromptHeld).toBe(false);
    expect(s.startedFor(result.snapshot.id)).toBe(true);
    expect(s.enqueue).not.toHaveBeenCalled();
    expect(decisionRows(s.queueDir)).not.toContainEqual(
      expect.objectContaining({ event: "wait", agentId: result.snapshot.id }),
    );
  } finally {
    await s.cleanup();
  }
});

test("Given mode off, When an agent creates a child while others work past the cap, Then the prompt starts now and no decision rows are written", async () => {
  // Given
  const s = await setup({ mode: "off", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    // When
    const result = await createAgentCommand(s.dependencies, {
      kind: "mcp",
      provider: "codex",
      cwd: s.workdir,
      workspaceId: "ws-child",
      title: "child",
      initialPrompt: "Say done.",
      subscribe: false,
      callerAgentId: s.parent.id,
    });

    // Then
    expect(result.initialPromptStarted).toBe(true);
    expect(result.initialPromptHeld).toBe(false);
    expect(s.startedFor(result.snapshot.id)).toBe(true);
    expect(s.enqueue).not.toHaveBeenCalled();
    expect(decisionRows(s.queueDir)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

test("Given the working cap is full, When an agent calls create_agent with a first prompt, Then the creator's tool result holds the held sentence with place 1", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  try {
    const catalog = createPaseoToolCatalog({
      agentManager: s.agentManager,
      agentStorage: s.dependencies.agentStorage,
      providerSnapshotManager: s.dependencies.providerSnapshotManager,
      logger,
      callerAgentId: s.parent.id,
      threadQueue: s.dependencies.threadQueue,
      agentMessages: () => s.line.delivery,
      agentSubscriptions: () => s.subscriptions.agentSubscriptions,
    });

    // When
    const result = await catalog.executeTool("create_agent", {
      relationship: { kind: "subagent" },
      workspace: { kind: "current" },
      title: "child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Write the release notes for 1.4.",
      subscribe: false,
    });

    // Then
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).toContain(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
  } finally {
    await s.cleanup();
  }
});

// Row 3, review finding B9: one ask of the rule decides a held first prompt, through the
// first-prompt door, and the creator's result names a real place in line.
test("Given the working cap is full, When an agent's create_agent call holds the child's first prompt on the real message line, Then the rule is asked once through the first-prompt door, the result names place 1, and every row keeps that door", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  const line = realMessageLine(s.threadQueue, s.working);
  try {
    const ask = vi.spyOn(s.threadQueue, "requestTurnStart");
    const catalog = createPaseoToolCatalog({
      agentManager: s.agentManager,
      agentStorage: s.dependencies.agentStorage,
      providerSnapshotManager: s.dependencies.providerSnapshotManager,
      logger,
      callerAgentId: s.parent.id,
      threadQueue: s.threadQueue,
      agentMessages: () => line.delivery,
      agentSubscriptions: () => s.subscriptions.agentSubscriptions,
    });

    // When
    const result = await catalog.executeTool("create_agent", {
      relationship: { kind: "subagent" },
      workspace: { kind: "current" },
      title: "child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Write the release notes for 1.4.",
      subscribe: false,
    });

    // Then: before any poll
    const child = s.agentManager.listAgents().find((agent) => agent.id !== s.parent.id);
    expect(child).toBeDefined();
    const childId = child!.id;
    expect(ask.mock.calls).toEqual([[childId, "first-prompt", expect.any(Number)]]);
    expect(JSON.stringify(result)).toContain(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
    expect(line.sent).toEqual([]);

    // When: the slot frees
    s.working.splice(0, s.working.length);
    for (let poll = 0; poll < 3; poll++) await line.poll();

    // Then
    expect(line.sent).toEqual([{ recipientId: childId, messageIds: [expect.any(String)] }]);
    const childRows = decisionRows(s.queueDir).filter((row) => row.agentId === childId);
    expect(childRows.map(({ event, door }) => ({ event, door }))).toEqual([
      { event: "wait", door: "first-prompt" },
      { event: "admit", door: "first-prompt" },
      { event: "start", door: "first-prompt" },
    ]);
  } finally {
    await line.close();
    await s.cleanup();
  }
});

test("Given the working cap is full, When a slot frees while the child's first prompt is being saved, Then the creator is never told held without a place, at most one wait row is written, and the prompt goes out once", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  const store = createMemoryAgentMessageQueueStore();
  const save = store.enqueue.bind(store);
  store.enqueue = async (input) => {
    const saved = await save(input);
    s.working.splice(0, s.working.length);
    return saved;
  };
  const line = realMessageLine(s.threadQueue, s.working, store);
  try {
    // When
    const result = await createAgentCommand(
      { ...s.dependencies, agentMessages: line.delivery },
      {
        kind: "mcp",
        provider: "codex",
        cwd: s.workdir,
        workspaceId: "ws-child",
        title: "child",
        initialPrompt: "Say done.",
        subscribe: false,
        callerAgentId: s.parent.id,
      },
    );

    // Then: "held" comes with a place in line, and no place means not held.
    const childId = result.snapshot.id;
    expect([result.initialPromptHeld, result.heldNotice?.includes("place 1") ?? false]).toEqual([
      result.initialPromptHeld,
      result.initialPromptHeld,
    ]);
    for (let poll = 0; poll < 3; poll++) await line.poll();
    expect(line.sent.filter((entry) => entry.recipientId === childId)).toHaveLength(1);
    expect(
      decisionRows(s.queueDir).filter((row) => row.agentId === childId && row.event === "wait")
        .length,
    ).toBeLessThanOrEqual(1);
  } finally {
    await line.close();
    await s.cleanup();
  }
});

// Row 3: the sender of a held message learns it at once from its tool result.
test("Given the working cap is full, When an agent calls send_agent_prompt for an idle agent, Then its tool result holds the held sentence with place 1", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  const line = realMessageLine(s.threadQueue, s.working);
  try {
    const { snapshot: target } = await createAgentCommand(s.dependencies, {
      kind: "session",
      config: { provider: "codex", cwd: s.workdir },
      workspaceId: "ws-target",
      background: false,
      labels: {},
      provisionalTitle: null,
      firstAgentContext: { attachments: [] },
    });
    const catalog = createPaseoToolCatalog({
      agentManager: s.agentManager,
      agentStorage: s.dependencies.agentStorage,
      providerSnapshotManager: s.dependencies.providerSnapshotManager,
      logger,
      callerAgentId: s.parent.id,
      threadQueue: s.threadQueue,
      agentMessages: () => line.delivery,
      agentSubscriptions: () => s.subscriptions.agentSubscriptions,
    });

    // When
    const result = await catalog.executeTool("send_agent_prompt", {
      agentId: target.id,
      prompt: "Check the deploy logs.",
      subscribe: false,
    });

    // Then
    expect(JSON.stringify(result)).toContain(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
    expect(line.sent).toEqual([]);
  } finally {
    await line.close();
    await s.cleanup();
  }
});

// Row 4: a prompt the USER types is never held by the cap and counts as the USER's own start.
test("Given the working cap is full, When the USER types a prompt into an idle agent, Then it starts at once, the rule is never asked, and its start is logged as the USER's own", async () => {
  // Given
  const s = await setup({ mode: "working", workingCap: 1, working: [BUSY_ELSEWHERE] });
  const line = realMessageLine(s.threadQueue, s.working);
  try {
    const ask = vi.spyOn(s.threadQueue, "requestTurnStart");

    // When
    await sendPromptToAgent({
      threadQueue: s.threadQueue,
      agentMessages: line.delivery,
      agentManager: s.agentManager,
      agentStorage: s.dependencies.agentStorage,
      agentId: s.parent.id,
      prompt: "Fix the login bug.",
      logger,
    });
    s.threadQueue.noteAgentState(s.parent.id, { working: true, awaitingPermission: false });

    // Then
    expect(s.startedFor(s.parent.id)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(decisionRows(s.queueDir).filter((row) => row.agentId === s.parent.id)).toEqual([
      expect.objectContaining({ event: "direct", door: "user" }),
    ]);
  } finally {
    await line.close();
    await s.cleanup();
  }
});
