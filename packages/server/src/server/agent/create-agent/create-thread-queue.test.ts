import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../../test-utils/session-stubs.js";
import type { AgentMessageDelivery } from "../agent-messages/delivery.js";
import type { PromptDispatchDisposition } from "../agent-prompt.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type { FinishSubscriptions } from "../finish-subscriptions/index.js";
import type { ThreadQueueMode, WorkingAgent } from "../thread-queue/decide.js";
import { createThreadQueue, describeHeldTurn } from "../thread-queue/index.js";
import { createPaseoToolCatalog } from "../tools/paseo-tools.js";
import { createAgentCommand } from "./create.js";

// The first prompt of an agent made by an agent waits on the message line when the working cap
// is full (plan: "Doors", "First prompt" test row). The USER's own creates never wait.

const logger = createTestLogger();
const START = Date.parse("2026-12-16T12:00:00.000Z");
const BUSY_ELSEWHERE: WorkingAgent = { agentId: "busy-elsewhere", awaitingPermission: false };

type Message = Parameters<AgentMessageDelivery["enqueue"]>[0];
type Receipt = Awaited<ReturnType<AgentMessageDelivery["enqueue"]>>;

/** A message line that only records what was put on it; the test delivers by hand. */
function fakeMessageLine() {
  const enqueued: Message[] = [];
  const deliveries: Array<(disposition: PromptDispatchDisposition) => void> = [];
  const enqueue = vi.fn(async (message: Message): Promise<Receipt> => {
    enqueued.push(message);
    const dispatched = Promise.withResolvers<PromptDispatchDisposition>();
    deliveries.push((disposition) => {
      message.onDispatch?.(disposition);
      dispatched.resolve(disposition);
    });
    return {
      status: "queued",
      messageId: message.messageId ?? `queued-${enqueued.length}`,
      activeTurnBehavior: message.activeTurnBehavior ?? "queue",
      guidance: "Queued, not delivered yet.",
      dispatched: dispatched.promise,
    };
  });
  return {
    enqueued,
    agentMessages: { enqueue },
    enqueue,
    deliverAll: () => {
      for (const deliver of deliveries) deliver("turn_started");
    },
  };
}

function fakeFinishSubscriptions() {
  const accept = vi.fn();
  const reject = vi.fn(async () => {});
  const register = vi.fn(async () => ({ accept, reject }));
  return {
    finishSubscriptions: { register } as unknown as FinishSubscriptions,
    register,
    accept,
    reject,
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
  const workdir = mkdtempSync(join(tmpdir(), "create-thread-queue-test-"));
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
  const line = fakeMessageLine();
  const finish = fakeFinishSubscriptions();
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const dependencies = {
    agentManager,
    agentStorage: storage,
    logger,
    providerSnapshotManager,
    finishSubscriptions: finish.finishSubscriptions,
    agentMessages: line.agentMessages,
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
    agentManager,
    dependencies,
    parent,
    line,
    finish,
    streamAgent,
    startedFor: (agentId: string) => streamAgent.mock.calls.some(([id]) => id === agentId),
    cleanup: async () => {
      agentManager.prepareForShutdown();
      await Promise.all(
        agentManager.listAgents().map((agent) => agentManager.closeAgent(agent.id)),
      );
      await agentManager.flushForShutdown();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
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
      notifyOnFinish: false,
      callerAgentId: s.parent.id,
    });

    // Then
    expect(result.initialPromptStarted).toBe(true);
    expect(result.initialPromptHeld).toBe(false);
    expect(s.startedFor(result.snapshot.id)).toBe(true);
    expect(s.line.enqueue).not.toHaveBeenCalled();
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
      notifyOnFinish: false,
      callerAgentId: s.parent.id,
    });

    // Then
    const childId = result.snapshot.id;
    expect(s.agentManager.getAgent(childId)).not.toBeNull();
    expect(result.initialPromptStarted).toBe(false);
    expect(result.initialPromptHeld).toBe(true);
    expect(result.initialPromptError).toBeNull();
    expect(s.startedFor(childId)).toBe(false);
    expect(s.line.enqueued).toHaveLength(1);
    expect(s.line.enqueued[0]).toMatchObject({
      recipientId: childId,
      source: { kind: "agent-message", agentId: s.parent.id },
    });
    expect(s.line.enqueued[0]?.text).toContain("Write the release notes for 1.4.");
    await expect
      .poll(() => decisionRows(s.queueDir))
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
    expect(s.line.enqueued).toHaveLength(1);
    expect(s.line.enqueued[0]?.recipientId).toBe(result.snapshot.id);
    expect(s.line.enqueued[0]?.text).toContain("Run the migration check.");
  } finally {
    await s.cleanup();
  }
});

test("Given a held first prompt with a finish notice, When the message line delivers it, Then the creator's notice is accepted exactly once and only after delivery", async () => {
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
      notifyOnFinish: true,
      callerAgentId: s.parent.id,
    });
    expect(result.initialPromptHeld).toBe(true);
    expect(s.finish.register).toHaveBeenCalledTimes(1);
    expect(s.finish.accept).not.toHaveBeenCalled();

    // When
    s.line.deliverAll();

    // Then
    await expect.poll(() => s.finish.accept.mock.calls.length).toBe(1);
    expect(s.finish.reject).not.toHaveBeenCalled();
    expect(s.finish.register).toHaveBeenCalledTimes(1);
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
      expect(s.line.enqueue).not.toHaveBeenCalled();
      await expect
        .poll(() => decisionRows(s.queueDir))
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
    expect(s.line.enqueue).not.toHaveBeenCalled();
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
      notifyOnFinish: false,
      callerAgentId: s.parent.id,
    });

    // Then
    expect(result.initialPromptStarted).toBe(true);
    expect(result.initialPromptHeld).toBe(false);
    expect(s.startedFor(result.snapshot.id)).toBe(true);
    expect(s.line.enqueue).not.toHaveBeenCalled();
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
      agentMessages: () => s.line.agentMessages as unknown as AgentMessageDelivery,
      finishSubscriptions: () => s.finish.finishSubscriptions,
    });

    // When
    const result = await catalog.executeTool("create_agent", {
      relationship: { kind: "subagent" },
      workspace: { kind: "current" },
      title: "child",
      provider: "codex/gpt-5.4",
      initialPrompt: "Write the release notes for 1.4.",
      notifyOnFinish: false,
    });

    // Then
    expect(s.line.enqueued).toHaveLength(1);
    expect(JSON.stringify(result)).toContain(describeHeldTurn({ working: 1, cap: 1, place: 1 }));
  } finally {
    await s.cleanup();
  }
});
