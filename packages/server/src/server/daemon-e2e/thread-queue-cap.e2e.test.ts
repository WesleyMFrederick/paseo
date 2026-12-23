import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { AgentPromptInput } from "../agent/agent-sdk-types.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

// One live run of the working cap on a throwaway daemon with its own PASEO_HOME (plan: Test
// strategy, "One live run"). Agent messages to idle agents go through the message line, which
// asks the thread queue before each start. Fake providers keep every turn open until the test
// releases it, so "working" is under the test's control.

const SENDS = 8;
const WORKING_CAP = 2;
const MARKER = /queued-job-(\d+)/;

function jobOf(prompt: AgentPromptInput): number | null {
  const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
  const match = MARKER.exec(text);
  return match ? Number(match[1]) : null;
}

function readRows(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("Given a working cap of 2, When an agent sends 8 messages to 8 idle agents, Then never more than 2 work at once, later starts follow rank, and all 8 are delivered", async () => {
  const starts: number[] = [];
  const turnsOpen: Array<() => void> = [];
  let working = 0;
  let mostWorking = 0;
  const cwd = await createTempDir("thread-queue-cap-e2e-", { cleanup: "manual" });
  let ctx: DaemonTestContext | undefined;
  try {
    ctx = await createDaemonTestContext({
      mcpEnabled: false,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          const job = jobOf(prompt);
          if (job === null) return;
          starts.push(job);
          working += 1;
          mostWorking = Math.max(mostWorking, working);
        },
        beforeTurnComplete: async (prompt) => {
          if (jobOf(prompt) === null) return;
          const open = Promise.withResolvers<void>();
          turnsOpen.push(open.resolve);
          await open.promise;
          working -= 1;
        },
      }),
    });
    const { client } = ctx;

    // Given
    const sender = await client.createAgent({ provider: "claude", cwd, title: "Sender" });
    const recipients = [];
    for (let job = 0; job < SENDS; job++) {
      recipients.push(await client.createAgent({ provider: "codex", cwd, title: `Job ${job}` }));
    }
    // Ranks run opposite to send order, so rank order and arrival order disagree.
    const rankOfJob = (job: number) => SENDS - job;
    const queueDir = path.join(ctx.daemon.paseoHome, "thread-queue");
    await mkdir(queueDir, { recursive: true });
    await writeFile(
      path.join(queueDir, "settings.json"),
      JSON.stringify({ version: 1, mode: "working", workingCap: WORKING_CAP, idleCap: 10 }),
    );
    await writeFile(
      path.join(queueDir, "order.json"),
      JSON.stringify({
        version: 1,
        writtenAt: new Date().toISOString(),
        exemptAgentIds: [],
        ranks: Object.fromEntries(recipients.map((agent, job) => [agent.id, rankOfJob(job)])),
      }),
    );
    const decisions = path.join(queueDir, "decisions.jsonl");

    // When
    const receipts = [];
    for (const [job, recipient] of recipients.entries()) {
      const receipt = await client.sendAgentMessage(recipient.id, `Please do queued-job-${job}.`, {
        sourceAgentId: sender.id,
      });
      receipts.push({
        disposition: receipt.disposition,
        deliveryStatus: receipt.deliveryStatus,
      });
    }

    // Then: two start, and the other six are recorded as waiting rather than started.
    expect(receipts).toStrictEqual([
      ...Array.from({ length: WORKING_CAP }, () => ({
        disposition: "turn_started",
        deliveryStatus: undefined,
      })),
      ...Array.from({ length: SENDS - WORKING_CAP }, () => ({
        disposition: undefined,
        deliveryStatus: "queued",
      })),
    ]);
    await expect.poll(() => starts.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(WORKING_CAP);
    await expect
      .poll(
        () =>
          new Set(
            readRows(decisions)
              .filter((row) => row.event === "wait")
              .map((row) => row.agentId),
          ).size,
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(SENDS - WORKING_CAP);
    expect(starts).toHaveLength(WORKING_CAP);

    // Each finished turn frees one slot, and exactly one more agent starts.
    for (let started = WORKING_CAP; started < SENDS; started++) {
      await expect.poll(() => turnsOpen.length, { timeout: 20_000 }).toBeGreaterThan(0);
      turnsOpen.shift()?.();
      await expect.poll(() => starts.length, { timeout: 20_000 }).toBe(started + 1);
    }
    await expect
      .poll(
        () => {
          for (const release of turnsOpen.splice(0)) release();
          return working;
        },
        { timeout: 20_000 },
      )
      .toBe(0);

    expect(mostWorking).toBeLessThanOrEqual(WORKING_CAP);
    expect([...starts].sort((x, y) => x - y)).toEqual([...Array(SENDS).keys()]);
    const laterRanks = starts.slice(WORKING_CAP).map(rankOfJob);
    expect(laterRanks).toEqual([...laterRanks].sort((x, y) => x - y));
    expect(readRows(decisions)).toContainEqual(expect.objectContaining({ event: "wait" }));
    const state = JSON.parse(readFileSync(path.join(queueDir, "state.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(state).toMatchObject({ version: 1, mode: "working", workingCap: WORKING_CAP });
  } finally {
    for (const release of turnsOpen.splice(0)) release();
    await ctx?.cleanup();
    await removeTempDir(cwd);
  }
}, 180_000);
