/**
 * Messages and plain agent-created first prompts ask before delivery. A yes reserves one
 * slot until the agent starts or 120 seconds pass. A no leaves delivery with the message
 * line, which polls again. Shadow records the decision without blocking; off never gates.
 * Only entry into the working set counts as a start. Permission waits leave that set.
 * The cleaner owns eligibility and reports successful closes separately from its picks.
 * Without settings the daemon creates neither files nor the queue directory.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  decideTurnStart,
  emptyMemory,
  pickIdleThreadToClose,
  rankOf,
  SLOT_HOLD_MS,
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
  heldNotice(agentId: string): string | undefined;
  noteAgentState(agentId: string, state: { working: boolean; awaitingPermission: boolean }): void;
  noteIdleClosed(agentId: string): void;
  noteClosedNotice(agentId: string): void;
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
  const working = new Map<string, { since: string; door: ThreadQueueDoor }>();
  const paused = new Set<string>();
  const notes = new Map<
    string,
    {
      at: number;
      event: "start" | "direct" | "ungated";
      door: ThreadQueueDoor;
      waitingSince?: number;
    }
  >();
  let idleCandidates: { agentId: string; idleSince: number }[] = [];
  let nextClose: string | null = null;
  let previousPick: string | null = null;
  let lastSettings: string | undefined;
  let lastOrder: string | undefined;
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

  function write(name: "decisions.jsonl" | "state.json", value: object) {
    try {
      const file = join(dir, name);
      const line = `${JSON.stringify(value)}\n`;
      if (name === "decisions.jsonl") appendFileSync(file, line);
      else {
        writeFileSync(`${file}.tmp`, line);
        renameSync(`${file}.tmp`, file);
      }
    } catch (error) {
      // Diagnostics must never block a prompt.
      onError?.(error);
    }
  }

  function row(event: string, agentId?: string, extra?: object) {
    write("decisions.jsonl", {
      ts: timestamp(),
      event,
      mode: settings?.mode ?? "off",
      cap: settings?.workingCap,
      agentId,
      rank: agentId ? rankOf(order, agentId) : null,
      ...extra,
    });
  }

  function publish() {
    if (!settings) return;
    const writtenAt = timestamp();
    const active = new Map(working);
    for (const { agentId, awaitingPermission } of workingAgents()) {
      if (!awaitingPermission && !active.has(agentId))
        active.set(agentId, { since: writtenAt, door: "unknown" });
    }
    write("state.json", {
      version: 1,
      writtenAt,
      mode: settings.mode,
      workingCap: settings.workingCap,
      working: Array.from(active, ([agentId, state]) => ({ agentId, ...state })),
      held: memory.admitted.map(({ agentId, at }) => ({
        agentId,
        since: new Date(at).toISOString(),
      })),
      waiting: sortWaiting(memory.waiting, order).map(({ agentId, waitingSince }, index) => ({
        agentId,
        since: new Date(waitingSince).toISOString(),
        rank: rankOf(order, agentId),
        place: index + 1,
      })),
      idle: { cap: settings.idleCap, closable: idleCandidates.length, nextClose },
      orderStale: stale,
    });
  }

  function expireStarts(time: number) {
    let expired = false;
    for (const [id, note] of notes) {
      if (time - note.at < SLOT_HOLD_MS) continue;
      notes.delete(id);
      if (note.event === "start") {
        memory.waiting = memory.waiting.filter((entry) => entry.agentId !== id);
        expired = true;
      }
    }
    if (memory.admitted.some((entry) => time - entry.at >= SLOT_HOLD_MS)) {
      memory.admitted = memory.admitted.filter((entry) => time - entry.at < SLOT_HOLD_MS);
      expired = true;
    }
    return expired;
  }

  function refreshOrder(time: number) {
    const orderText = read("order.json");
    const orderChanged = orderText !== lastOrder;
    if (orderChanged) {
      lastOrder = orderText;
      order =
        orderText === undefined ? null : (orderSchema.safeParse(parse(orderText)).data ?? null);
    }
    const isStale = order !== null && time - Date.parse(order.writtenAt) > ORDER_STALE_MS;
    if (isStale !== stale) row(isStale ? "order-stale" : "order-fresh");
    const changed = orderChanged || isStale !== stale;
    stale = isStale;
    return changed;
  }

  function activeSettings(starting = false): ThreadQueueSettings | null {
    const raw = read("settings.json");
    const changed = raw !== lastSettings;
    if (changed) {
      const previousMode = settings?.mode ?? "off";
      lastSettings = raw;
      settings = raw === undefined ? undefined : settingsSchema.safeParse(parse(raw)).data;
      if (!settings || settings.mode === "off") {
        memory = { ...emptyMemory(), lastAdmitAt: now() };
        notes.clear();
        order = null;
        lastOrder = undefined;
        stale = false;
        previousPick = nextClose = null;
      }
      if (raw !== undefined && !settings) row("config-error");
      if (!starting && previousMode !== (settings?.mode ?? "off")) row("settings-change");
    }
    if (!settings) return null;
    if (settings.mode === "off") {
      if (changed) publish();
      return null;
    }
    const time = now();
    const orderChanged = refreshOrder(time);
    if (expireStarts(time) || changed || orderChanged) publish();
    return settings;
  }

  activeSettings(true);

  function startFor(agentId: string) {
    const note = notes.get(agentId);
    if (note) return note;
    const door: ThreadQueueDoor = paused.has(agentId) ? "permission-resume" : "unknown";
    return { event: "ungated", door, waitingSince: undefined };
  }

  return {
    requestTurnStart(agentId, door, waitingSince) {
      const current = activeSettings();
      if (!current) return true;
      const waiter = memory.waiting.find((entry) => entry.agentId === agentId);
      if (waiter) {
        door = waiter.door;
        waitingSince = waiter.waitingSince;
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
      const newWait = !waiter && reason === "wait";
      if (newWait) {
        row(current.mode === "shadow" ? "would-wait" : "wait", agentId, { door });
      } else if (reason === "admit" || reason === "stall-admit") {
        row(reason, agentId, { door });
      }
      if (reason === "exempt") {
        notes.set(agentId, { event: "ungated", door: "exempt", at: now() });
      } else if (decision.allowed && reason !== "already-admitted") {
        notes.set(agentId, { event: "start", door, waitingSince, at: now() });
      } else if (!decision.allowed && notes.get(agentId)?.event === "start") {
        notes.delete(agentId);
      }
      const previous = memory;
      memory = decision.memory;
      if (
        newWait ||
        reason === "admit" ||
        reason === "stall-admit" ||
        previous.waiting.length !== memory.waiting.length
      )
        publish();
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
    heldNotice(agentId) {
      const place = this.placeInLine(agentId);
      if (place === null) return undefined;
      const status = this.status();
      return status ? describeHeldTurn({ ...status, place }) : undefined;
    },
    noteAgentState(agentId, state) {
      const busy = state.working && !state.awaitingPermission;
      if (!busy) {
        if (state.awaitingPermission) paused.add(agentId);
        else paused.delete(agentId);
        if (working.delete(agentId)) {
          activeSettings();
          publish();
        }
        return;
      }
      if (working.has(agentId)) return;
      const current = activeSettings();
      const { event, door, waitingSince } = startFor(agentId);
      paused.delete(agentId);
      working.set(agentId, { since: timestamp(), door });
      if (current) {
        notes.delete(agentId);
        memory.admitted = memory.admitted.filter((entry) => entry.agentId !== agentId);
        memory.waiting = memory.waiting.filter((entry) => entry.agentId !== agentId);
        row(event, agentId, {
          door,
          working: workingAgents().filter(
            (entry) => entry.agentId !== agentId && !entry.awaitingPermission,
          ).length,
          waitedMs: waitingSince === undefined ? undefined : Math.max(0, now() - waitingSince),
        });
      }
      publish();
    },
    noteUnaskedStart(agentId, event, door) {
      if (!activeSettings()) return;
      const waitingSince =
        event === "direct"
          ? memory.waiting.find((entry) => entry.agentId === agentId)?.waitingSince
          : undefined;
      notes.set(agentId, { event, door, at: now(), waitingSince });
    },
    noteDiscard(agentId, messageIds) {
      if (activeSettings()) row("discard", agentId, { messageIds });
    },
    pickIdleToClose(candidates) {
      const current = activeSettings();
      idleCandidates = candidates;
      nextClose = current
        ? pickIdleThreadToClose({ idleCap: current.idleCap, order, candidates })
        : null;
      const wouldClose = current?.mode === "both" ? null : nextClose;
      if (wouldClose && wouldClose !== previousPick) row("would-close", wouldClose);
      previousPick = wouldClose;
      publish();
      return current?.mode === "both" ? nextClose : null;
    },
    noteIdleClosed(agentId) {
      const current = activeSettings();
      if (!current) return;
      row("idle-close", agentId);
      idleCandidates = idleCandidates.filter((candidate) => candidate.agentId !== agentId);
      nextClose = pickIdleThreadToClose({
        idleCap: current.idleCap,
        order,
        candidates: idleCandidates,
      });
      publish();
    },
    noteClosedNotice(agentId) {
      if (activeSettings()) row("closed-notice", agentId);
    },
  };
}
