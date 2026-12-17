import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNoWaitResult, runSendCommand } from "./send.js";

const sendAgentMessage = vi.fn();
const waitForFinish = vi.fn();
const close = vi.fn();

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({ sendAgentMessage, waitForFinish, close })),
}));

// Same sentence the daemon builds with describeHeldTurn in the server's thread queue.
const heldSentence =
  "Held by the working cap: place 1 in line, 4 threads working against a cap of 4. It starts on its own when a slot frees; do not send it again.";
const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

const agentId = "11111111-1111-4111-8111-111111111111";

describe("buildNoWaitResult", () => {
  it("reports the behavior the host applied to an agent's message", () => {
    expect(
      buildNoWaitResult(agentId, {
        deliveryStatus: "queued",
        activeTurnBehavior: "steer",
        guidance: "The agent is idle, so your message starts a turn now.",
      }),
    ).toEqual({
      agentId,
      status: "queued",
      activeTurnBehavior: "steer",
      message: "The agent is idle, so your message starts a turn now.",
    });
  });

  it("leaves the behavior out when the host does not report one", () => {
    expect(buildNoWaitResult(agentId, {})).toEqual({
      agentId,
      status: "sent",
      message: "Message sent, not waiting for completion",
    });
  });
});

describe("paseo send to a recipient held by the working cap", () => {
  const originalAgentId = process.env.PASEO_AGENT_ID;
  let stderr: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PASEO_AGENT_ID = "sender-agent";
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
    if (originalAgentId === undefined) delete process.env.PASEO_AGENT_ID;
    else process.env.PASEO_AGENT_ID = originalAgentId;
  });

  function pendingWait() {
    let finish: (state: unknown) => void = () => {};
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    waitForFinish.mockImplementation(() => {
      markStarted();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    return { started, finish: (state: unknown) => finish(state) };
  }

  it("Given a held receipt, When sent with --no-wait, Then the printed result holds the held sentence", async () => {
    // Given
    sendAgentMessage.mockResolvedValue({ deliveryStatus: "sent", heldNotice: heldSentence });

    // When
    const result = await runSendCommand(
      agentId,
      "do the thing",
      { wait: false, daemonTarget },
      {} as never,
    );

    // Then
    expect(JSON.stringify(result.data)).toContain(heldSentence);
  });

  it("Given a held receipt, When sent and waiting, Then the held sentence is on stderr before the wait ends", async () => {
    // Given
    sendAgentMessage.mockResolvedValue({ deliveryStatus: "sent", heldNotice: heldSentence });
    const wait = pendingWait();

    // When
    let settled = false;
    const running = runSendCommand(agentId, "do the thing", { daemonTarget }, {} as never).finally(
      () => {
        settled = true;
      },
    );
    await wait.started;

    // Then
    expect(stderr.join("\n")).toContain(heldSentence);
    expect(settled).toBe(false);
    wait.finish({ status: "idle", final: null });
    await expect(running).resolves.toMatchObject({ data: { status: "completed" } });
  });

  it("Given a receipt without a held notice, When sent with or without --no-wait, Then no held sentence prints", async () => {
    // Given
    sendAgentMessage.mockResolvedValue({ deliveryStatus: "sent" });
    waitForFinish.mockResolvedValue({ status: "idle", final: null });

    // When
    const noWait = await runSendCommand(
      agentId,
      "do the thing",
      { wait: false, daemonTarget },
      {} as never,
    );
    const waited = await runSendCommand(agentId, "do the thing", { daemonTarget }, {} as never);

    // Then
    expect(JSON.stringify([noWait.data, waited.data])).not.toContain("Held by the working cap");
    expect(stderr.join("\n")).not.toContain("Held by the working cap");
  });
});
