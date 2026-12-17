import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { resolveCallerAgentId as resolveRunCallerAgentId } from "../../utils/caller-agent.js";
import {
  resolveExistingRunWorkspace,
  runRunCommand,
  waitsForFinish,
  type AgentRunOptions,
} from "./run";

const createAgent = vi.fn();
const waitForFinish = vi.fn();
const daemonFetchWorkspaces = vi.fn();
const sendMessage = vi.fn();
const close = vi.fn();

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    createAgent,
    waitForFinish,
    fetchWorkspaces: daemonFetchWorkspaces,
    fetchAgent: vi.fn(async () => null),
    sendMessage,
    close,
  })),
  getDaemonHost: vi.fn(() => "ws://127.0.0.1:6767"),
}));

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

// Answers fetchAgent the way a daemon does: an unknown id is an error.
function daemonWithAgents(...agentIds: string[]) {
  return {
    async fetchAgent({ agentId }: { agentId: string }) {
      if (!agentIds.includes(agentId)) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      return { agent: { id: agentId } };
    },
  };
}

describe("run wait policy", () => {
  it("waits by default and stops waiting on --no-wait or a legacy alias", () => {
    expect(waitsForFinish({})).toBe(true);
    expect(waitsForFinish({ wait: false })).toBe(false);
    expect(waitsForFinish({ background: true })).toBe(false);
    expect(waitsForFinish({ detach: true })).toBe(false);
  });
});

describe("managed agent caller context", () => {
  it("uses a trimmed PASEO_AGENT_ID when the target daemon runs that agent", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("parent-agent"), {
        PASEO_AGENT_ID: "  parent-agent  ",
      }),
    ).resolves.toBe("parent-agent");
  });

  it("runs without a caller when PASEO_AGENT_ID belongs to another daemon", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("other-agent"), {
        PASEO_AGENT_ID: "parent-agent",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"] as const)(
    "preserves %s instead of dropping the caller",
    async (code) => {
      const disconnectedDaemon = {
        async fetchAgent(): Promise<never> {
          throw new DaemonConnectionError("Caller lookup transport failed", code);
        },
      };

      await expect(
        resolveRunCallerAgentId(disconnectedDaemon, { PASEO_AGENT_ID: "parent-agent" }),
      ).rejects.toBeInstanceOf(DaemonConnectionError);
    },
  );

  it("omits blank caller ids", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents(), { PASEO_AGENT_ID: "   " }),
    ).resolves.toBeUndefined();
  });
});

describe("existing run workspace resolution", () => {
  it("queries the daemon for an exact workspace id and uses its directory", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [{ id: "workspace-2", workspaceDirectory: "/workspace/two" }],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "workspace-2")).resolves.toEqual({
      id: "workspace-2",
      cwd: "/workspace/two",
    });
    expect(fetchWorkspaces).toHaveBeenCalledWith({
      filter: { query: "workspace-2" },
      page: { limit: 200 },
    });
  });

  it("rejects a workspace id absent from daemon state", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "missing")).rejects.toMatchObject(
      {
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace not found: missing",
      },
    );
  });
});

// validateRunOptions runs before the CLI ever connects to a daemon, so these
// invalid combinations reject without one running.
describe("runRunCommand option validation", () => {
  const originalWorkspaceId = process.env.PASEO_WORKSPACE_ID;

  beforeEach(() => {
    delete process.env.PASEO_WORKSPACE_ID;
  });

  afterEach(() => {
    if (originalWorkspaceId === undefined) {
      delete process.env.PASEO_WORKSPACE_ID;
    } else {
      process.env.PASEO_WORKSPACE_ID = originalWorkspaceId;
    }
  });

  async function expectInvalidOptions(
    options: Omit<AgentRunOptions, "daemonTarget">,
    messageMatch: RegExp,
  ) {
    await expect(
      runRunCommand("do something", { ...options, daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "INVALID_OPTIONS",
      message: expect.stringMatching(messageMatch),
    });
  }

  it("rejects --new-workspace combined with --workspace", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", workspace: "ws-1" },
      /--new-workspace and --workspace cannot be combined/,
    );
  });

  it("allows explicit worktree workspace creation through validation", async () => {
    // Explicit workspace creation with no --workspace
    // must clear validation. It still fails later (provider resolution), which
    // is enough to prove the new guard did not reject it.
    await expect(
      runRunCommand(
        "do something",
        { newWorkspace: "worktree", provider: undefined, daemonTarget },
        {} as never,
      ),
    ).rejects.not.toMatchObject({ code: "INVALID_OPTIONS" });
  });

  it("rejects unknown new workspace kinds", async () => {
    await expectInvalidOptions({ newWorkspace: "container" }, /Unsupported new workspace kind/);
  });

  it("rejects two workspace creation flags", async () => {
    await expectInvalidOptions(
      { newWorkspace: "local", worktree: "legacy-slug" },
      /--new-workspace and --worktree cannot be combined/,
    );
  });

  it("rejects an unknown worktree creation mode before connecting", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", worktreeMode: "container" },
      /Unsupported worktree mode/,
    );
  });
});

describe("run --agent forwarding", () => {
  const snapshot = {
    id: "agent-1",
    status: "running",
    provider: "omp",
    cwd: "/repo",
    title: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    daemonFetchWorkspaces.mockResolvedValue({
      entries: [{ id: "ws-1", workspaceDirectory: "/repo" }],
      pageInfo: { nextCursor: null },
    });
    createAgent.mockResolvedValue(snapshot);
    close.mockResolvedValue(undefined);
  });

  function lastCreateAgentRequest(): Record<string, unknown> {
    return createAgent.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  }

  it("sends the agent name as a provider option and leaves the model alone", async () => {
    await runRunCommand(
      "do something",
      { provider: "omp", agent: "scout", workspace: "ws-1", background: true, daemonTarget },
      {} as never,
    );

    const request = lastCreateAgentRequest();
    expect(request.providerOptions).toEqual({ agent: "scout" });
    expect(request.model).toBeUndefined();
    // The name is provider-native state, so it must not become a top-level
    // create-agent field.
    expect(request).not.toHaveProperty("agent");
  });

  it("keeps the model selection independent of the agent selection", async () => {
    await runRunCommand(
      "do something",
      {
        provider: "omp",
        model: "gpt-5.4",
        agent: "scout",
        workspace: "ws-1",
        background: true,
        daemonTarget,
      },
      {} as never,
    );

    const request = lastCreateAgentRequest();
    expect(request.model).toBe("gpt-5.4");
    expect(request.providerOptions).toEqual({ agent: "scout" });
  });

  it("omits provider options when no agent is requested", async () => {
    await runRunCommand(
      "do something",
      { provider: "omp", workspace: "ws-1", background: true, daemonTarget },
      {} as never,
    );

    expect(lastCreateAgentRequest()).not.toHaveProperty("providerOptions");
  });

  it("forwards the agent name on the structured-output path", async () => {
    waitForFinish.mockResolvedValue({
      status: "idle",
      lastMessage: '{"answer":"ok"}',
      final: snapshot,
    });

    await runRunCommand(
      "do something",
      {
        provider: "omp",
        agent: "scout",
        workspace: "ws-1",
        outputSchema: '{"type":"object","properties":{"answer":{"type":"string"}}}',
        daemonTarget,
      },
      {} as never,
    );

    expect(lastCreateAgentRequest().providerOptions).toEqual({ agent: "scout" });
  });

  it("rejects a blank agent name before connecting", async () => {
    await expect(
      runRunCommand("do something", { provider: "omp", agent: "   ", daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "INVALID_AGENT_OPTION",
      message: "--agent cannot be empty",
    });
    expect(createAgent).not.toHaveBeenCalled();
  });
});

describe("paseo run from an agent held by the working cap", () => {
  // Same sentence the daemon builds with describeHeldTurn in the server's thread queue.
  const heldSentence =
    "Held by the working cap: place 1 in line, 4 threads working against a cap of 4. It starts on its own when a slot frees; do not send it again.";
  const snapshot = {
    id: "agent-1",
    status: "idle",
    provider: "omp",
    cwd: "/repo",
    title: null,
  };
  let stderr: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    daemonFetchWorkspaces.mockResolvedValue({
      entries: [{ id: "ws-1", workspaceDirectory: "/repo" }],
      pageInfo: { nextCursor: null },
    });
    close.mockResolvedValue(undefined);
    stderr = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(" "));
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["--no-wait", { wait: false }],
    ["--detach", { detach: true }],
  ])(
    "Given a held created agent, When run with %s, Then the printed result holds the held sentence",
    async (_flag, flags) => {
      // Given
      createAgent.mockResolvedValue({ ...snapshot, heldNotice: heldSentence });

      // When
      const result = await runRunCommand(
        "do something",
        { provider: "omp", workspace: "ws-1", ...flags, daemonTarget },
        {} as never,
      );

      // Then
      expect(JSON.stringify(result.data)).toContain(heldSentence);
    },
  );

  it("Given a held created agent, When run waiting, Then the held sentence is on stderr before the wait ends", async () => {
    // Given
    createAgent.mockResolvedValue({ ...snapshot, heldNotice: heldSentence });
    let finish: (state: unknown) => void = () => {};
    let markStarted: () => void = () => {};
    const waitStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    waitForFinish.mockImplementation(() => {
      markStarted();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });

    // When
    let settled = false;
    const running = runRunCommand(
      "do something",
      { provider: "omp", workspace: "ws-1", daemonTarget },
      {} as never,
    ).finally(() => {
      settled = true;
    });
    await waitStarted;

    // Then
    expect(stderr.join("\n")).toContain(heldSentence);
    expect(settled).toBe(false);
    finish({ status: "idle", final: snapshot });
    await expect(running).resolves.toMatchObject({ data: { status: "completed" } });
  });

  it("Given a created agent without a held notice, When run with or without --no-wait, Then no held sentence prints", async () => {
    // Given
    createAgent.mockResolvedValue(snapshot);
    waitForFinish.mockResolvedValue({ status: "idle", final: snapshot });

    // When
    const noWait = await runRunCommand(
      "do something",
      { provider: "omp", workspace: "ws-1", wait: false, daemonTarget },
      {} as never,
    );
    const waited = await runRunCommand(
      "do something",
      { provider: "omp", workspace: "ws-1", daemonTarget },
      {} as never,
    );

    // Then
    expect(JSON.stringify([noWait.data, waited.data])).not.toContain("Held by the working cap");
    expect(stderr.join("\n")).not.toContain("Held by the working cap");
  });
});
