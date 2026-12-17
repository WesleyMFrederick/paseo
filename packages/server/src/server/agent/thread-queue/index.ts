import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  decideTurnStart,
  emptyMemory,
  pickIdleThreadToClose,
  rankOf,
  sortWaiting,
  type ThreadQueueDoor,
  type ThreadQueueOrder,
  type ThreadQueueSettings,
  type WorkingAgent,
} from "./decide.js";

const settingsSchema = z.object({
  version: z.literal(1),
  mode: z.enum(["off", "shadow", "working", "both"]),
  workingCap: z.number().int().positive(),
  idleCap: z.number().int().nonnegative(),
});
const orderSchema = z.object({
  version: z.literal(1),
  writtenAt: z.string(),
  exemptAgentIds: z.array(z.string()).default([]),
  ranks: z.record(z.string(), z.number()),
});
const ORDER_STALE_MS = 5 * 60_000;

interface Status {
  working: number;
  cap: number;
}

export interface ThreadQueue {
  requestTurnStart(agentId: string, door: ThreadQueueDoor, waitingSince: number): boolean;
  placeInLine(agentId: string): number | null;
  status(): Status | null;
  noteWorking(agentId: string): void;
  noteUnaskedStart(agentId: string, event: "direct" | "ungated", door: ThreadQueueDoor): void;
  noteDiscard(agentId: string, messageIds: string[]): void;
  pickIdleToClose(candidates: { agentId: string; idleSince: number }[]): string | null;
}

export function describeHeldTurn({ working, cap, place }: Status & { place: number }): string {
  return `Held by the working cap: place ${place} in line, ${working} threads working against a cap of ${cap}. It starts on its own when a slot frees; do not send it again.`;
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function createThreadQueue({
  dir,
  now,
  workingAgents,
  onError,
}: {
  dir: string;
  now: () => number;
  workingAgents: () => WorkingAgent[];
  onError?: (error: unknown) => void;
}): ThreadQueue {
  let memory = emptyMemory();
  memory.lastAdmitAt = now();
  let lastValid: string | undefined;
  let lastInvalid: string | undefined;
  let settings: ThreadQueueSettings | undefined;
  let order: ThreadQueueOrder | null = null;
  let stale = false;

  function read(name: string): string | undefined {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) onError?.(error);
      return undefined;
    }
  }

  function timestamp() {
    return new Date(now()).toISOString();
  }

  function write(name: string, value: object, append: boolean) {
    try {
      mkdirSync(dir, { recursive: true });
      const save = append ? appendFileSync : writeFileSync;
      save(join(dir, name), `${JSON.stringify(value)}\n`);
    } catch (error) {
      // Diagnostics must never block a prompt.
      onError?.(error);
    }
  }

  function row(event: string, agentId?: string, extra?: object) {
    write(
      "decisions.jsonl",
      {
        ts: timestamp(),
        event,
        agentId,
        rank: agentId ? rankOf(order, agentId) : null,
        ...extra,
      },
      true,
    );
  }

  function activeSettings(): ThreadQueueSettings | null {
    const raw = read("settings.json");
    if (raw === undefined) return null;
    if (raw !== lastValid) {
      if (raw === lastInvalid) return null;
      const result = settingsSchema.safeParse(parse(raw));
      if (!result.success) {
        lastInvalid = raw;
        row("config-error");
        return null;
      }
      settings = result.data;
      if (lastValid !== undefined) row("settings-change");
      lastValid = raw;
      write("state.json", { ...settings, updatedAt: timestamp() }, false);
    }
    if (!settings || settings.mode === "off") return null;
    const orderText = read("order.json");
    order = orderText === undefined ? null : (orderSchema.safeParse(parse(orderText)).data ?? null);
    if (order) {
      const isStale = now() - Date.parse(order.writtenAt) > ORDER_STALE_MS;
      if (isStale !== stale) row(isStale ? "order-stale" : "order-fresh");
      stale = isStale;
    }
    return settings;
  }

  return {
    requestTurnStart(agentId, door, waitingSince) {
      const current = activeSettings();
      if (!current) {
        memory = { ...emptyMemory(), lastAdmitAt: now() };
        return true;
      }
      const decision = decideTurnStart({
        agentId,
        door,
        waitingSince,
        now: now(),
        settings: current,
        order,
        working: workingAgents(),
        memory,
      });
      const { reason } = decision;
      if (reason === "wait" && !memory.waiting.some((entry) => entry.agentId === agentId)) {
        row(current.mode === "shadow" ? "would-wait" : "wait", agentId, { door });
      } else if (reason === "admit" || reason === "stall-admit") {
        row("admit", agentId, { door, reason });
      }
      memory = decision.memory;
      return decision.allowed;
    },
    placeInLine(agentId) {
      if (!activeSettings()) return null;
      const index = sortWaiting(memory.waiting, order).findIndex(
        (entry) => entry.agentId === agentId,
      );
      return index < 0 ? null : index + 1;
    },
    status() {
      const current = activeSettings();
      if (!current || current.mode === "shadow") return null;
      return {
        working: workingAgents().filter((entry) => !entry.awaitingPermission).length,
        cap: current.workingCap,
      };
    },
    noteWorking(agentId) {
      const index = memory.admitted.findIndex((entry) => entry.agentId === agentId);
      if (index >= 0) memory.admitted.splice(index, 1);
    },
    noteUnaskedStart(agentId, event, door) {
      if (activeSettings()) row(event, agentId, { door });
    },
    noteDiscard(agentId, messageIds) {
      if (activeSettings()) row("discard", agentId, { messageIds });
    },
    pickIdleToClose(candidates) {
      const current = activeSettings();
      if (!current) return null;
      const pick = pickIdleThreadToClose({ idleCap: current.idleCap, order, candidates });
      if (pick === null) return null;
      const close = current.mode === "both";
      row(close ? "idle-close" : "would-close", pick);
      return close ? pick : null;
    },
  };
}
