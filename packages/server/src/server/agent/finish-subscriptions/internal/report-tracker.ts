import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";

export type FinishActivityEvent =
  | { type: "turn_started"; turnId?: string }
  | { type: "turn_completed"; turnId?: string }
  /** A permission was requested or answered: an answer enters the running turn as input. */
  | { type: "permission" }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      status: ToolCallTimelineItem["status"];
    };

/** One dispatch of a prompt carrying only the caller's own `finished` notices. */
export interface EchoTicket {
  readonly echoTicket: true;
}

export interface ReportTracker {
  /** The watched child sent an agent message to its caller during this turn. */
  markReported(): void;
  /** Live child stream activity that shows whether substantive work continued after reporting. */
  onActivity(event: FinishActivityEvent): void;
  /** True when the child already messaged its caller and started no further tool work since. */
  isReported(): boolean;
  /** A prompt carrying only the caller's own `finished` notices is about to reach the child. */
  expectEchoTurn(): EchoTicket;
  /** That prompt started the turn with this id: the turn is an echo unless other input cancels it. */
  resolveEchoTurn(ticket: EchoTicket, turnId: string): void;
  /** That prompt started no turn, or its turn's id is unknown: no turn becomes an echo by it. */
  dropEchoTurn(ticket: EchoTicket): void;
  /** Other input reached the child: the running turn and every ticket issued so far are no echo. */
  cancelEcho(): void;
  /** True while the child runs a turn whose start id matches a resolved, uncancelled ticket. */
  isEcho(): boolean;
}

// Resolved echo ids whose completion never arrives are dropped beyond this many.
const MAX_ECHO_TURNS = 8;

export function isSendAgentPromptTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (normalized === "send_agent_prompt") return true;
  if (getPaseoToolLeafName(normalized) === "send_agent_prompt") return true;
  return (
    normalized === "paseo_send_agent_prompt" ||
    normalized === "mcp_paseo_send_agent_prompt" ||
    normalized.endsWith("__send_agent_prompt") ||
    normalized.endsWith(".send_agent_prompt")
  );
}

/**
 * Tracks whether a watched child already reported to its caller at the end of its current turn.
 * A child that sends a message and wraps up does not need a duplicate `finished` wakeup; a child
 * that runs further tools or starts a new turn clears the mark so its later completion still fires.
 */
export function createReportTracker(options: { remote: boolean }): ReportTracker {
  let reported = false;
  let workedAfterReport = false;
  // A watch starts for turn 1; only a turn_started after a completed turn begins a later turn.
  // Ignoring turn 1's own turn_started prevents a late remote observation frame from clearing a
  // report that already arrived over the send route.
  let turnEnded = false;
  // On a remote child, the send_agent_message RPC can reach the caller's host slightly before
  // earlier tool_call frames drain on the observation WebSocket. Once the matching send tool
  // arrives on the stream, anything before it is discarded and later tools still clear the mark.
  let awaitingSendTool = false;
  const activeToolCalls = new Set<string>();
  const activeSendCalls = new Set<string>();
  // Echo turns, by turn id: a turn is an echo only when its start id matches an id a ticket
  // resolved to. The id and the start may arrive in either order. Anything unknown is no echo.
  const pendingTickets = new Set<EchoTicket>();
  const echoTurnIds = new Set<string>();
  let currentTurnId: string | undefined;

  return {
    markReported() {
      reported = true;
      workedAfterReport = false;
      awaitingSendTool = options.remote && activeSendCalls.size === 0;
    },
    onActivity(event) {
      if (event.type === "permission") {
        // The answer is input from outside the caller's notices; the turn may report anew.
        pendingTickets.clear();
        echoTurnIds.clear();
        return;
      }
      if (event.type === "turn_completed") {
        turnEnded = true;
        // Only the named turn ends; an id-less or repeated completion leaves a newer turn alone.
        if (event.turnId !== undefined) {
          echoTurnIds.delete(event.turnId);
          if (currentTurnId === event.turnId) currentTurnId = undefined;
        }
        return;
      }
      if (event.type === "turn_started") {
        currentTurnId = event.turnId;
        if (!turnEnded) return;
        turnEnded = false;
        reported = false;
        workedAfterReport = false;
        awaitingSendTool = false;
        activeToolCalls.clear();
        activeSendCalls.clear();
        return;
      }
      if (isSendAgentPromptTool(event.name)) {
        if (event.status === "running") activeSendCalls.add(event.callId);
        else activeSendCalls.delete(event.callId);
        if (awaitingSendTool) {
          awaitingSendTool = false;
          workedAfterReport = false;
        }
        return;
      }
      if (event.status === "running") {
        activeToolCalls.add(event.callId);
        if (reported) workedAfterReport = true;
      } else {
        const wasActive = activeToolCalls.delete(event.callId);
        if (!wasActive && reported) workedAfterReport = true;
      }
    },
    isReported() {
      return reported && !workedAfterReport;
    },
    expectEchoTurn() {
      const ticket: EchoTicket = { echoTicket: true };
      pendingTickets.add(ticket);
      return ticket;
    },
    resolveEchoTurn(ticket, turnId) {
      // A ticket cancelled before it resolved never makes its turn an echo.
      if (!pendingTickets.delete(ticket)) return;
      echoTurnIds.add(turnId);
      if (echoTurnIds.size > MAX_ECHO_TURNS) echoTurnIds.delete(echoTurnIds.values().next().value!);
    },
    dropEchoTurn(ticket) {
      pendingTickets.delete(ticket);
    },
    cancelEcho() {
      pendingTickets.clear();
      echoTurnIds.clear();
    },
    isEcho() {
      return currentTurnId !== undefined && echoTurnIds.has(currentTurnId);
    },
  };
}
