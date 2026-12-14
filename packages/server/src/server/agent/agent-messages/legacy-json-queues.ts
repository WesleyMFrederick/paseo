// COMPAT(jsonAgentQueues): added in fork 0.21.2 merge, remove after 2027-06-13.
import { readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { AgentAttachmentSchema, QueuedProviderSwitchSchema } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";
import type { DaemonDatabase } from "../../database/index.js";
import { agentPromptSourceSchema } from "./envelope.js";
import { importQueuedMessages } from "./internal/sqlite-store.js";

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
 * into the SQLite queue store. Run it before delivery restores queues. Once every file imports,
 * the directory is renamed to `agent-queues.imported-<timestamp>` so it is never read again. A
 * file that cannot be imported is logged and the directory stays, so the next start retries it;
 * messages already imported are skipped. Returns the number of messages imported.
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

  let imported = 0;
  let failed = false;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) {
      continue;
    }
    const recipientId = entry.name.slice(0, -".json".length);
    const filePath = join(queuesDir, entry.name);
    try {
      const file = LegacyRecipientQueueFileSchema.parse(
        JSON.parse(await readFile(filePath, "utf8")),
      );
      imported += importQueuedMessages(database, { recipientId, ...file });
    } catch (error) {
      failed = true;
      logger.warn({ err: error, path: filePath }, "Failed to import legacy agent message queue");
    }
  }

  if (failed) {
    return imported;
  }
  const importedDir = `${queuesDir}.imported-${Date.now()}`;
  await rename(queuesDir, importedDir);
  logger.info({ imported, path: importedDir }, "Imported legacy agent message queues");
  return imported;
}
