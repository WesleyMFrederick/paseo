import { describe, expect, test } from "vitest";
import { createReportTracker } from "./report-tracker.js";

describe("a turn started only by the caller's own finished notice is an echo", () => {
  test("Given the caller's notice started the watch's first turn, When that turn starts, Then it is an echo until it completes", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    // When
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // Then
    expect(tracker.isEcho()).toBe(true);
    tracker.onActivity({ type: "turn_completed", turnId: "echo-1" });
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn ended, When the child starts its next turn by itself, Then that turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    tracker.onActivity({ type: "turn_completed", turnId: "echo-1" });
    // When
    tracker.onActivity({ type: "turn_started", turnId: "own-2" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn is running, When other input enters it, Then it is no longer an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // When
    tracker.cancelEcho();
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn is running, When it reaches a permission checkpoint, Then it is no longer an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // When
    tracker.onActivity({ type: "permission" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given the caller's notice is being dispatched, When other input arrives before the notice's turn is known, Then that turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    const ticket = tracker.expectEchoTurn();
    // When
    tracker.cancelEcho();
    tracker.resolveEchoTurn(ticket, "echo-1");
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given the notice's turn is known but its start is not observed yet, When other input reaches the child, Then that turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    // When
    tracker.cancelEcho();
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn is running, When another caller notice enters it without starting a turn, Then the running turn stays an echo and the next turn is not one", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // When
    tracker.dropEchoTurn(tracker.expectEchoTurn());
    // Then
    expect(tracker.isEcho()).toBe(true);
    tracker.onActivity({ type: "turn_completed", turnId: "echo-1" });
    tracker.onActivity({ type: "turn_started", turnId: "own-2" });
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given the notice's turn start was observed first, When its turn id becomes known afterwards, Then that turn is an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    const ticket = tracker.expectEchoTurn();
    tracker.onActivity({ type: "turn_started", turnId: "echo-1" });
    // When
    tracker.resolveEchoTurn(ticket, "echo-1");
    // Then
    expect(tracker.isEcho()).toBe(true);
  });

  test("Given the caller's notice started a turn, When a turn starts without a turn id, Then it is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    // When
    tracker.onActivity({ type: "turn_started" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given observation opened after the notice's turn began, When that turn completes and the child starts its next turn by itself, Then the next turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-1");
    // When
    tracker.onActivity({ type: "turn_completed", turnId: "echo-1" });
    tracker.onActivity({ type: "turn_started", turnId: "own-2" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given echo turn A ended and echo turn B started, When A's completion is recorded again, Then B is still an echo and A's state does not carry past B", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-a");
    tracker.onActivity({ type: "turn_started", turnId: "echo-a" });
    tracker.onActivity({ type: "turn_completed", turnId: "echo-a" });
    tracker.resolveEchoTurn(tracker.expectEchoTurn(), "echo-b");
    tracker.onActivity({ type: "turn_started", turnId: "echo-b" });
    // When
    tracker.onActivity({ type: "turn_completed", turnId: "echo-a" });
    tracker.onActivity({ type: "turn_completed" });
    // Then
    expect(tracker.isEcho()).toBe(true);
    tracker.onActivity({ type: "turn_completed", turnId: "echo-b" });
    tracker.onActivity({ type: "turn_started", turnId: "own-c" });
    expect(tracker.isEcho()).toBe(false);
  });
});
