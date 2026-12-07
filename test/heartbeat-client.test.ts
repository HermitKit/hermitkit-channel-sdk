import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ monitor: vi.fn(), beat: vi.fn(), getLastBeat: vi.fn(), notifyStart: vi.fn() }));
vi.mock("../src/monitor/monitor.js", () => ({ monitorHermitKitProvider: mocks.monitor }));
vi.mock("../src/api/api.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/api/api.js")>(),
  beat: mocks.beat, getLastBeat: mocks.getLastBeat, notifyStart: mocks.notifyStart,
  notifyStop: vi.fn(async () => ({ ret: 0 })),
}));

import { createHermitKitClient, type HermitKitClient } from "../src/client.js";
import { saveHermitKitAccount } from "../src/auth/accounts.js";
import * as qrLogin from "../src/auth/login-qr.js";

describe("client heartbeat lifecycle", () => {
  let stateDir: string;
  let client: HermitKitClient;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_795_000_050_000);
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-heartbeat-test-"));
    mocks.beat.mockReset().mockResolvedValue(0);
    mocks.getLastBeat.mockReset().mockResolvedValue(1_795_000_000_000);
    mocks.notifyStart.mockReset().mockResolvedValue({ ret: 0 });
    mocks.monitor.mockReset().mockImplementation(({ abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise<void>(resolve => { abortSignal.addEventListener("abort", () => resolve(), { once: true }); }));
    client = createHermitKitClient({
      stateDir, accountId: "bot", token: "bot-token", baseUrl: "https://channel.test", appBaseUrl: "https://app.test",
    });
  });
  afterEach(async () => {
    await client.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("uses the saved QR userid and AppSvr URL, without refreshing on control messages", async () => {
    saveHermitKitAccount("bot", { userId: "bound-user" });
    await client.start();
    expect(mocks.beat).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "https://app.test", token: "bot-token" }));
    expect(mocks.getLastBeat).toHaveBeenCalledWith(expect.objectContaining({ body: { id: "bound-user" } }));
    expect(client.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
    for (const text of ['{"action":"sync_heat"}', '{"action":"list_session"}', '{"action":"future_command"}', "not-json"]) {
      await client.debugControlMessage({ from: "another-user", text });
      expect(client.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
    }
    await mocks.monitor.mock.calls[0][0].onMessage({
      from_user_id: "another-user", session_id: "cmd_session", item_list: [],
    }, {});
    expect(client.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    await client.start();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.beat).toHaveBeenCalledTimes(3);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(4);
    await client.stop();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.beat).toHaveBeenCalledTimes(3);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(4);
    expect(client.lastSyncHeartbeatAt).toBeUndefined();
  });

  it("lets raw-token integrations specify the bound userid explicitly", async () => {
    saveHermitKitAccount("bot", { userId: "cached-user" });
    client = createHermitKitClient({ stateDir, accountId: "bot", token: "bot-token", userId: " explicit-user " });
    await client.start();
    expect(mocks.getLastBeat).toHaveBeenCalledWith(expect.objectContaining({ body: { id: "explicit-user" } }));
  });

  it("switches to the new QR user and token when a running client is rebound", async () => {
    saveHermitKitAccount("bot", { userId: "old-user" });
    await client.start();
    const oldSignal = mocks.getLastBeat.mock.calls[0][0].abortSignal as AbortSignal;
    vi.spyOn(qrLogin, "waitForHermitKitLogin").mockResolvedValue({
      connected: true, message: "connected", accountId: "new-bot", botToken: "new-token", userId: "new-user",
    });
    await client.loginWithQrWait("qr");
    expect(oldSignal.aborted).toBe(true);
    expect(mocks.getLastBeat).toHaveBeenLastCalledWith(expect.objectContaining({
      baseUrl: "https://app.test", token: "new-token", body: { id: "new-user" },
    }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(3);
    expect(mocks.beat).toHaveBeenCalledTimes(2);
  });

  it("stops heartbeats when stopped during notifyStart", async () => {
    let finish!: (response: { ret: number }) => void;
    saveHermitKitAccount("bot", { userId: "bound-user" });
    mocks.notifyStart.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const starting = client.start();
    await client.stop();
    expect((mocks.getLastBeat.mock.calls[0][0].abortSignal as AbortSignal).aborted).toBe(true);
    finish({ ret: 0 });
    await starting;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.monitor).not.toHaveBeenCalled();
    expect(mocks.beat).toHaveBeenCalledOnce();
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
  });

  it("stops polling when the message monitor exits and starts fresh on restart", async () => {
    saveHermitKitAccount("bot", { userId: "bound-user" });
    mocks.monitor.mockResolvedValueOnce(undefined);
    await client.start();
    await client.waitUntilStopped();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(client.running).toBe(false);
    expect(client.lastSyncHeartbeatAt).toBeUndefined();
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    await client.start();
    expect(client.running).toBe(true);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(2);
  });
});
