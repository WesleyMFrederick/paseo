/**
 * The thread-queue rule: whether an agent may start a turn now, given the working cap, the order
 * file and what the rule remembers. Pure: the caller owns files, clocks and logging.
 */

export type ThreadQueueMode = "off" | "shadow" | "working" | "both";

/** How a turn start reached the rule. */
export type ThreadQueueDoor =
  | "message"
  | "first-prompt"
  | "user"
  | "exempt"
  | "schedule"
  | "permission-resume"
  | "unknown";

export interface ThreadQueueSettings {
  version: 1;
  mode: ThreadQueueMode;
  workingCap: number;
  idleCap: number;
}

export interface ThreadQueueOrder {
  version: 1;
  writtenAt: string;
  exemptAgentIds: string[];
  /** A lower number goes first. Agents missing from it go after every ranked agent. */
  ranks: Record<string, number>;
}

export interface WorkingAgent {
  agentId: string;
  /** An agent stopped at a permission prompt holds no slot. */
  awaitingPermission: boolean;
}

export interface ThreadQueueMemory {
  /** Agents let in whose turn does not show as working yet. */
  admitted: { agentId: string; at: number }[];
  waiting: { agentId: string; door: ThreadQueueDoor; waitingSince: number; lastAskedAt: number }[];
  lastAdmitAt: number | null;
}

export type TurnStartReason =
  | "off"
  | "exempt"
  | "admit"
  | "already-admitted"
  | "wait"
  | "stall-admit";

export interface TurnStartDecision {
  allowed: boolean;
  reason: TurnStartReason;
  /** Place in line when the agent waits, or would wait in shadow mode. */
  place: number | null;
  memory: ThreadQueueMemory;
}

/** A let-in agent whose turn never shows as working gives its slot back after this. */
export const SLOT_HOLD_MS = 120_000;
/** A waiter that stopped asking for this long while others kept asking leaves the line. */
export const WAITER_FORGET_MS = 10_000;
/** The first in line goes over the cap once nobody was let in for this long. */
export const STALL_AFTER_MS = 600_000;

export function emptyMemory(): ThreadQueueMemory {
  return { admitted: [], waiting: [], lastAdmitAt: null };
}

export function rankOf(order: ThreadQueueOrder | null, agentId: string): number | null {
  const rank = order?.ranks[agentId];
  return typeof rank === "number" ? rank : null;
}

/** The line: lower rank first, unranked last, ties to whoever waited longest. */
export function sortWaiting(
  waiting: ThreadQueueMemory["waiting"],
  order: ThreadQueueOrder | null,
): ThreadQueueMemory["waiting"] {
  return [...waiting].sort((a, b) => {
    const rankA = rankOf(order, a.agentId) ?? Number.POSITIVE_INFINITY;
    const rankB = rankOf(order, b.agentId) ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA < rankB ? -1 : 1;
    return a.waitingSince - b.waitingSince;
  });
}

export function decideTurnStart(input: {
  now: number;
  agentId: string;
  door: ThreadQueueDoor;
  waitingSince: number;
  settings: ThreadQueueSettings;
  order: ThreadQueueOrder | null;
  working: WorkingAgent[];
  memory: ThreadQueueMemory;
}): TurnStartDecision {
  const { now, agentId, settings, order, working } = input;
  if (settings.mode === "off") {
    return { allowed: true, reason: "off", place: null, memory: input.memory };
  }
  const shadow = settings.mode === "shadow";
  const workingIds = new Set(working.map((entry) => entry.agentId));
  const admitted = input.memory.admitted.filter(
    (entry) => now - entry.at < SLOT_HOLD_MS && !workingIds.has(entry.agentId),
  );
  // Silence counts against the asker's own last ask, so a clock jump forgets nobody.
  const reference =
    input.memory.waiting.find((entry) => entry.agentId === agentId)?.lastAskedAt ?? now;
  const othersWaiting = input.memory.waiting.filter(
    (entry) => entry.agentId !== agentId && reference - entry.lastAskedAt <= WAITER_FORGET_MS,
  );
  const lastAdmitAt = input.memory.lastAdmitAt;

  if (order?.exemptAgentIds.includes(agentId)) {
    return {
      allowed: true,
      reason: "exempt",
      place: null,
      memory: { admitted, waiting: othersWaiting, lastAdmitAt },
    };
  }
  if (admitted.some((entry) => entry.agentId === agentId)) {
    return {
      allowed: true,
      reason: "already-admitted",
      place: null,
      memory: { admitted, waiting: othersWaiting, lastAdmitAt },
    };
  }

  const waiting = [
    ...othersWaiting,
    { agentId, door: input.door, waitingSince: input.waitingSince, lastAskedAt: now },
  ];
  const busy = working.filter((entry) => !entry.awaitingPermission).length;
  const free = settings.workingCap - busy - admitted.length;
  const place = sortWaiting(waiting, order).findIndex((entry) => entry.agentId === agentId) + 1;
  const letIn = (reason: "admit" | "stall-admit"): TurnStartDecision => ({
    allowed: true,
    reason,
    place: null,
    memory: {
      admitted: [...admitted, { agentId, at: now }],
      waiting: othersWaiting,
      lastAdmitAt: now,
    },
  });
  if (place <= free) return letIn("admit");
  const stalled =
    place === 1 &&
    now - input.waitingSince >= STALL_AFTER_MS &&
    (lastAdmitAt === null || now - lastAdmitAt >= STALL_AFTER_MS);
  if (stalled) return letIn("stall-admit");
  return {
    allowed: shadow,
    reason: "wait",
    place,
    memory: { admitted, waiting, lastAdmitAt },
  };
}

/**
 * The idle thread to close while more than `idleCap` are open: unranked first, then the highest
 * rank number, then the one idle longest.
 */
export function pickIdleThreadToClose(input: {
  idleCap: number;
  order: ThreadQueueOrder | null;
  candidates: { agentId: string; idleSince: number }[];
}): string | null {
  if (input.candidates.length <= input.idleCap) return null;
  const [pick] = [...input.candidates].sort((a, b) => {
    const rankA = rankOf(input.order, a.agentId) ?? Number.POSITIVE_INFINITY;
    const rankB = rankOf(input.order, b.agentId) ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA > rankB ? -1 : 1;
    return a.idleSince - b.idleSince;
  });
  return pick?.agentId ?? null;
}
