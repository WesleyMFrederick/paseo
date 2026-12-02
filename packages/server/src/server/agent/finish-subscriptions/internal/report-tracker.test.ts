import { describe, expect, test } from "vitest";
import { createReportTracker } from "./report-tracker.js";

describe("a turn started only by the caller's own finished notice is an echo", () => {
  test("Given the caller's notice is about to start the watch's first turn, When that turn starts, Then it is an echo until it completes", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    // When
    tracker.onActivity({ type: "turn_started" });
    // Then
    expect(tracker.isEcho()).toBe(true);
    tracker.onActivity({ type: "turn_completed" });
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn ended, When the child starts its next turn by itself, Then that turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    tracker.onActivity({ type: "turn_started" });
    tracker.onActivity({ type: "turn_completed" });
    // When
    tracker.onActivity({ type: "turn_started" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn is running, When other input enters it, Then it is no longer an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    tracker.onActivity({ type: "turn_started" });
    // When
    tracker.cancelEcho();
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn was expected, When other input arrives before the turn starts, Then the turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    // When
    tracker.cancelEcho();
    tracker.onActivity({ type: "turn_started" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given the caller's notice did not start a turn, When a later turn starts, Then that turn is not an echo", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    // When
    tracker.clearExpectedEcho();
    tracker.onActivity({ type: "turn_started" });
    // Then
    expect(tracker.isEcho()).toBe(false);
  });

  test("Given an echo turn is running, When another caller notice enters it without starting a turn, Then the running turn stays an echo and the next turn is not one", () => {
    // Given
    const tracker = createReportTracker({ remote: false });
    tracker.expectEchoTurn();
    tracker.onActivity({ type: "turn_started" });
    // When
    tracker.expectEchoTurn();
    tracker.clearExpectedEcho();
    // Then
    expect(tracker.isEcho()).toBe(true);
    tracker.onActivity({ type: "turn_completed" });
    tracker.onActivity({ type: "turn_started" });
    expect(tracker.isEcho()).toBe(false);
  });
});
