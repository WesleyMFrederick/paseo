// COMPAT(jsonAgentQueues): added in fork 0.21.2 merge, remove after 2027-06-13.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { AgentAttachmentSchema, QueuedProviderSwitchSchema } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonDatabase, SchemaModule } from "../../database/index.js";
import { agentPromptSourceSchema } from "./envelope.js";
import { importQueuedMessages } from "./internal/sqlite-store.js";

/**
 * Records every legacy queue file whose messages were imported, keyed by file name and content
 * hash, in the same transaction as the messages, so a file whose archive move failed is never
 * imported twice. Its own store, so it never shares a version counter with the queue store.
 */
export const legacyAgentQueueImportsSchema: SchemaModule = {
  name: "legacy_agent_queue_imports",
  migrations: [
    {
      up: (sql) =>
        sql.exec(
          "CREATE TABLE legacy_agent_queue_imports (" +
            "file_name TEXT NOT NULL, content_sha256 TEXT NOT NULL, imported_at TEXT NOT NULL, " +
            "PRIMARY KEY (file_name, content_sha256))",
        ),
    },
  ],
};

const LegacyQueuedMessageSchema = z.object({
  id: z.string().min(1),
  recipientId: z.string().min(1),
  seq: z.number().int().positive(),
  enqueuedAt: z.string().min(1),
  text: z.string(),
  attachments: z.array(AgentAttachmentSchema),
  source: agentPromptSourceSchema.nullable(),
  sessionMode: z.string().min(1).optional(),
  providerSwitch: QueuedProviderSwitchSchema.optional(),
  unarchive: z.boolean(),
  clearPendingPermissions: z.boolean(),
  urgency: z.enum(["steer", "interrupt"]).nullable(),
  held: z.boolean(),
  state: z.enum(["queued", "dispatching"]),
  dispatchAttemptedAt: z.string().min(1).optional(),
  fingerprint: z.string().optional(),
});

const LegacyRecipientQueueFileSchema = z.object({
  version: z.literal(1),
  nextSeq: z.number().int().positive(),
  items: z.array(LegacyQueuedMessageSchema),
});

/**
 * Moves the queues an earlier fork daemon kept as `$PASEO_HOME/agent-queues/<recipientId>.json`
 * into the SQLite queue store. Run it before delivery restores queues, on a database opened with
 * `legacyAgentQueueImportsSchema`. A file's messages and its import record commit together, and
 * a recorded file is never imported again, so a later start never requeues messages delivered or
 * withdrawn since. Each imported file is then moved to `agent-queues.imported-<timestamp>/`; a
 * failed move is retried on the next start. A file that cannot be imported is logged and stays,
 * so the next start retries it. The directory is removed once it is empty.
 * Returns the number of messages imported.
 */
export async function importLegacyJsonAgentQueues(input: {
  paseoHome: string;
  database: DaemonDatabase;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<number> {
  const { paseoHome, database, logger } = input;
  const queuesDir = join(paseoHome, "agent-queues");
  let entries;
  try {
    entries = await readdir(queuesDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  const importedDir = `${queuesDir}.imported-${Date.now()}`;
  let imported = 0;
  let movedFiles = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) {
      continue;
    }
    const recipientId = entry.name.slice(0, -".json".length);
    const filePath = join(queuesDir, entry.name);
    try {
      const contents = await readFile(filePath, "utf8");
      const contentSha256 = createHash("sha256").update(contents).digest("hex");
      imported += database.write((sql) => {
        const recorded = sql.get<{ present: number }>(
          "SELECT 1 AS present FROM legacy_agent_queue_imports " +
            "WHERE file_name = ? AND content_sha256 = ?",
          entry.name,
          contentSha256,
        );
        if (recorded) {
          return 0;
        }
        const file = LegacyRecipientQueueFileSchema.parse(JSON.parse(contents));
        const count = importQueuedMessages(database, { recipientId, ...file });
        sql.run(
          "INSERT INTO legacy_agent_queue_imports (file_name, content_sha256, imported_at) " +
            "VALUES (?, ?, ?)",
          entry.name,
          contentSha256,
          new Date().toISOString(),
        );
        return count;
      });
      if (movedFiles === 0) {
        await mkdir(importedDir, { recursive: true });
      }
      await rename(filePath, join(importedDir, entry.name));
      movedFiles += 1;
    } catch (error) {
      logger.warn({ err: error, path: filePath }, "Failed to import legacy agent message queue");
    }
  }

  try {
    await rmdir(queuesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTEMPTY") {
      throw error;
    }
  }
  if (movedFiles > 0) {
    logger.info({ imported, path: importedDir }, "Imported legacy agent message queues");
  }
  return imported;
}
