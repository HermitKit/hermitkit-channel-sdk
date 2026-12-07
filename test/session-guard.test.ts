import { describe, it, expect, beforeEach } from "vitest";
import {
  SESSION_EXPIRED_ERRCODE,
  pauseSession,
  isSessionPaused,
  getRemainingPauseMs,
  assertSessionActive,
  _resetForTest,
} from "../src/api/session-guard.js";

describe("session-guard", () => {
  beforeEach(() => _resetForTest());

  it("exposes the session-expired errcode", () => {
    expect(SESSION_EXPIRED_ERRCODE).toBe(-14);
  });

  it("pauses a session for ~1 hour", () => {
    pauseSession("acct-1");
    expect(isSessionPaused("acct-1")).toBe(true);
    expect(getRemainingPauseMs("acct-1")).toBeGreaterThan(3_599_000);
  });

  it("assertSessionActive throws while paused", () => {
    expect(() => assertSessionActive("acct-2")).not.toThrow();
    pauseSession("acct-2");
    expect(() => assertSessionActive("acct-2")).toThrow(/session paused/);
  });

  it("is not paused for unknown accounts", () => {
    expect(isSessionPaused("nope")).toBe(false);
  });
});
