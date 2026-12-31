import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  getUpdates: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock("../src/api/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/api.js")>();
  return { ...actual, getUpdates: apiMocks.getUpdates, getConfig: apiMocks.getConfig };
});

import { configureStateDir } from "../src/storage/state-dir.js";
import { monitorHermitKitProvider } from "../src/monitor/monitor.js";
import { getSyncBufFilePath, loadGetUpdatesBuf } from "../src/storage/sync-buf.js";

describe("monitorHermitKitProvider", () => {
  let stateDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-monitor-test-"));
    configureStateDir(stateDir);
    apiMocks.getConfig.mockResolvedValue({ ret: 0, typing_ticket: "ticket" });
  });

  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    fs.rmSync(stateDir, { recursive: true, force: true });
    configureStateDir(undefined);
    vi.clearAllMocks();
  });

  it("passes cancellation to the long poll and ignores a response racing with shutdown", async () => {
    const controller = new AbortController();
    let reply!: (value: { ret: number; get_updates_buf: string; msgs: { from_user_id: string }[] }) => void;
    apiMocks.getUpdates.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve; }));
    const onMessage = vi.fn();
    const onStatus = vi.fn();
    const monitoring = monitorHermitKitProvider({
      baseUrl: "https://example.invalid", cdnBaseUrl: "https://cdn.example.invalid", accountId: "bot",
      abortSignal: controller.signal, onMessage, onStatus,
    });
    controller.abort();
    reply({ ret: 0, get_updates_buf: "must-not-advance", msgs: [{ from_user_id: "user" }] });
    await monitoring;

    expect(apiMocks.getUpdates).toHaveBeenCalledWith(expect.objectContaining({ abortSignal: controller.signal }));
    expect(onMessage).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
    expect(apiMocks.getConfig).not.toHaveBeenCalled();
    expect(loadGetUpdatesBuf(getSyncBufFilePath("bot"))).toBeUndefined();
  });

  it("does not enter a retry delay when shutdown was requested by the status callback", async () => {
    const controller = new AbortController();
    apiMocks.getUpdates.mockRejectedValueOnce(new Error("network unavailable"));
    const monitoring = monitorHermitKitProvider({
      baseUrl: "https://example.invalid", cdnBaseUrl: "https://cdn.example.invalid", accountId: "bot",
      abortSignal: controller.signal, onMessage: vi.fn(), onStatus: () => controller.abort(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await monitoring;
    expect(apiMocks.getUpdates).toHaveBeenCalledOnce();
  });

  it("ends normally when stopped during a retry delay", async () => {
    const controller = new AbortController();
    apiMocks.getUpdates.mockRejectedValueOnce(new Error("network unavailable"));
    const monitoring = monitorHermitKitProvider({
      baseUrl: "https://example.invalid", cdnBaseUrl: "https://cdn.example.invalid", accountId: "bot",
      abortSignal: controller.signal, onMessage: vi.fn(),
    });
    const stopped = monitoring.then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(await stopped).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(apiMocks.getUpdates).toHaveBeenCalledOnce();
  });

  it("delivers all gateway senders even if an old caller supplies allowFrom", async () => {
    const controller = new AbortController();
    apiMocks.getUpdates.mockResolvedValue({
      ret: 0,
      get_updates_buf: "next",
      msgs: [
        { from_user_id: "blocked", context_token: "ctx-blocked" },
        { from_user_id: "allowed", context_token: "ctx-allowed" },
      ],
    });
    const onMessage = vi.fn(async (msg: { from_user_id?: string }) => {
      if (msg.from_user_id === "allowed") controller.abort();
    });

    await monitorHermitKitProvider({
      baseUrl: "https://example.invalid",
      cdnBaseUrl: "https://cdn.example.invalid",
      token: "token",
      accountId: "bot",
      ...{ allowFrom: ["allowed"] }, // pre-upgrade JavaScript caller
      abortSignal: controller.signal,
      onMessage,
    });

    expect(onMessage.mock.calls.map(([msg]) => msg.from_user_id)).toEqual(["blocked", "allowed"]);
    expect(apiMocks.getConfig).toHaveBeenCalledTimes(2);
    expect(apiMocks.getConfig).toHaveBeenCalledWith(expect.objectContaining({ ilinkUserId: "allowed" }));
  });
});
