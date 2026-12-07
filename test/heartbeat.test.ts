import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ beat: vi.fn(), getLastBeat: vi.fn() }));
vi.mock("../src/api/api.js", () => mocks);
import { HeartbeatMonitor } from "../src/monitor/heartbeat.js";

describe("heartbeat scheduling", () => {
  let monitor: HeartbeatMonitor;
  const options = { baseUrl: "https://app.test", token: "bot-token", userId: "user" };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_795_000_050_000);
    mocks.beat.mockReset().mockResolvedValue(0);
    mocks.getLastBeat.mockReset().mockResolvedValue(1_795_000_000_000);
    monitor = new HeartbeatMonitor();
  });
  afterEach(() => {
    monitor.stop();
    vi.useRealTimers();
  });

  it("reports every 3s, reads every 2s, and preserves the server timestamp", async () => {
    monitor.start(options);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.beat).toHaveBeenCalledOnce();
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    expect(monitor.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(2);
    expect(mocks.beat).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.beat).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.beat).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(4);
    expect(mocks.beat).toHaveBeenCalledTimes(3);
    expect(monitor.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
  });

  it("lets the cached timestamp expire on errors and clears it when the record is absent", async () => {
    mocks.getLastBeat.mockResolvedValueOnce(1_795_000_000_000)
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockRejectedValueOnce(new Error("getLastBeat failed: errcode=1005"))
      .mockResolvedValueOnce(undefined);
    mocks.beat.mockResolvedValueOnce(1001).mockRejectedValueOnce(new Error("network unavailable"));
    monitor.start(options);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(monitor.lastSyncHeartbeatAt).toBe(1_795_000_000_000);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(monitor.lastSyncHeartbeatAt).toBeUndefined();
    expect(mocks.beat).toHaveBeenCalledTimes(3);
  });

  it("does not overlap requests or let a slow bot report block user polling", async () => {
    let finishBeat!: (code: number) => void;
    let finishRead!: (time: number) => void;
    mocks.beat.mockImplementationOnce(() => new Promise<number>(resolve => { finishBeat = resolve; }));
    mocks.getLastBeat.mockImplementationOnce(() => new Promise<number>(resolve => { finishRead = resolve; }));
    monitor.start(options);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.beat).toHaveBeenCalledOnce();
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    finishRead(1_795_000_000_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(2);
    expect(mocks.beat).toHaveBeenCalledOnce();
    finishBeat(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mocks.beat).toHaveBeenCalledTimes(2);
  });

  it("aborts old requests and ignores late replies after rebinding or stopping", async () => {
    let finishOldRead!: (time: number) => void;
    let finishNewRead!: (time: number) => void;
    mocks.getLastBeat.mockImplementationOnce(() => new Promise<number>(resolve => { finishOldRead = resolve; }))
      .mockImplementationOnce(() => new Promise<number>(resolve => { finishNewRead = resolve; }));
    monitor.start(options);
    const oldSignal = mocks.getLastBeat.mock.calls[0][0].abortSignal as AbortSignal;
    monitor.start({ ...options, token: "new-token", userId: "new-user" });
    expect(oldSignal.aborted).toBe(true);
    expect(mocks.getLastBeat.mock.calls[1][0]).toMatchObject({ token: "new-token", body: { id: "new-user" } });
    finishOldRead(1_795_000_050_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.lastSyncHeartbeatAt).toBeUndefined();
    monitor.stop();
    expect((mocks.getLastBeat.mock.calls[1][0].abortSignal as AbortSignal).aborted).toBe(true);
    finishNewRead(1_795_000_050_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(monitor.lastSyncHeartbeatAt).toBeUndefined();
    expect(mocks.beat).toHaveBeenCalledTimes(2);
    expect(mocks.getLastBeat).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only reports bot presence when there is no bound userid", async () => {
    monitor.start({ ...options, userId: " " });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.beat).toHaveBeenCalledTimes(3);
    expect(mocks.getLastBeat).not.toHaveBeenCalled();
    expect(monitor.lastSyncHeartbeatAt).toBeUndefined();
  });

  it("stops both loops when the parent lifecycle is aborted", async () => {
    const controller = new AbortController();
    monitor.start({ ...options, abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.lastSyncHeartbeatAt).toBeDefined();
    controller.abort();
    expect(monitor.lastSyncHeartbeatAt).toBeUndefined();
    monitor.start({ ...options, abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mocks.beat).toHaveBeenCalledOnce();
    expect(mocks.getLastBeat).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
