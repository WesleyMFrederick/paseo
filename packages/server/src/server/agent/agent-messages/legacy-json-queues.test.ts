import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
  importLegacyJsonAgentQueues,
  legacyAgentQueueImportsSchema,
  type PersistedQueuedMessage,
} from "./index.js";

const openDatabases: DaemonDatabase[] = [];
const temporaryHomes: string[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) {
    database.close();
  }
  vi.restoreAllMocks();
  await Promise.all(
    temporaryHomes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
  );
});

async function createHome(): Promise<{ home: string; database: DaemonDatabase }> {
  const home = await mkdtemp(join(tmpdir(), "paseo-legacy-queues-"));
  temporaryHomes.push(home);
  const database = openDaemonDatabase({
    path: join(home, "paseo.db"),
    modules: [agentMessageQueueSchema, legacyAgentQueueImportsSchema],
    logger: createTestLogger(),
  });
  openDatabases.push(database);
  return { home, database };
}

function legacyItem(overrides: Partial<PersistedQueuedMessage>): PersistedQueuedMessage {
  return {
    id: "msg",
    recipientId: "agent-1",
    seq: 1,
    enqueuedAt: "2026-11-30T07:00:00.000Z",
    text: "hello",
    attachments: [],
    source: null,
    unarchive: true,
    clearPendingPermissions: false,
    urgency: null,
    held: false,
    state: "queued",
    ...overrides,
  };
}

async function writeLegacyQueue(home: string, recipientId: string, contents: string) {
  await mkdir(join(home, "agent-queues"), { recursive: true });
  await writeFile(join(home, "agent-queues", `${recipientId}.json`), contents);
}

test("imports held and dispatching legacy messages with their state and sequence once", async () => {
  const { home, database } = await createHome();
  const held = legacyItem({ id: "held", seq: 4, held: true, fingerprint: "fp-held" });
  const dispatching = legacyItem({
    id: "dispatching",
    seq: 6,
    state: "dispatching",
    dispatchAttemptedAt: "2026-11-30T07:01:00.000Z",
  });
  await writeLegacyQueue(
    home,
    "agent-1",
    JSON.stringify({ version: 1, nextSeq: 9, items: [held, dispatching] }),
  );
  const logger = createTestLogger();

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(2);
  const store = createSqliteAgentMessageQueueStore(database);
  await expect(store.listByRecipient("agent-1")).resolves.toEqual([held, dispatching]);
  // The next message continues after the legacy queue's counter.
  const next = await store.enqueue({ ...legacyItem({ id: "next" }) });
  expect(next).toMatchObject({ status: "inserted", record: { seq: 9 } });
  await expect(access(join(home, "agent-queues"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    (await readdir(home)).filter((name) => name.startsWith("agent-queues.imported-")),
  ).toHaveLength(1);

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(0);
  await expect(store.listByRecipient("agent-1")).resolves.toHaveLength(3);
});

test("moves each imported file out so a restart never requeues delivered messages", async () => {
  const { home, database } = await createHome();
  const item = legacyItem({ id: "delivered" });
  await writeLegacyQueue(
    home,
    "agent-1",
    JSON.stringify({ version: 1, nextSeq: 2, items: [item] }),
  );
  await writeLegacyQueue(home, "agent-2", "{not json");
  const logger = createTestLogger();
  const store = createSqliteAgentMessageQueueStore(database);

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(1);
  await expect(store.listByRecipient("agent-1")).resolves.toEqual([item]);
  await expect(access(join(home, "agent-queues", "agent-1.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(access(join(home, "agent-queues", "agent-2.json"))).resolves.toBeUndefined();

  // Delivery removes the message from the store before the next daemon start.
  await store.remove("agent-1", [item.id]);

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(0);
  await expect(store.listByRecipient("agent-1")).resolves.toEqual([]);
  await expect(access(join(home, "agent-queues", "agent-2.json"))).resolves.toBeUndefined();
});

test("never imports a recorded file again when its archive move failed", async () => {
  const { home, database } = await createHome();
  const item = legacyItem({ id: "msg" });
  await writeLegacyQueue(
    home,
    "agent-1",
    JSON.stringify({ version: 1, nextSeq: 2, items: [item] }),
  );
  const now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  // A directory where the archived file would land makes the move fail with EISDIR.
  const blockedDestination = join(home, `agent-queues.imported-${now}`, "agent-1.json");
  await mkdir(blockedDestination, { recursive: true });
  await writeFile(join(blockedDestination, "keep"), "");
  const logger = createTestLogger();
  const store = createSqliteAgentMessageQueueStore(database);

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(1);
  await expect(access(join(home, "agent-queues", "agent-1.json"))).resolves.toBeUndefined();

  // Delivery removes the message from the store before the next daemon start.
  await store.remove("agent-1", [item.id]);

  await expect(importLegacyJsonAgentQueues({ paseoHome: home, database, logger })).resolves.toBe(0);
  await expect(store.listByRecipient("agent-1")).resolves.toEqual([]);
});
