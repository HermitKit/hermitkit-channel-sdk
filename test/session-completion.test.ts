import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiHttpError, ApiNetworkError } from "../src/api/api.js";
import { SessionCompletionNotifier } from "../src/session/completion.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

describe("session completion scheduling", () => {
  const notifiers: SessionCompletionNotifier[] = [];
  const create = (send = vi.fn(async (_sessionId: string, _signal: AbortSignal) => 0)) => {
    const notifier = new SessionCompletionNotifier(send);
    notifiers.push(notifier);
    return { notifier, send };
  };

  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(100_000); });
  afterEach(() => {
    for (const notifier of notifiers.splice(0)) notifier.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("reports every completion immediately without heartbeat timers", async () => {
    const { notifier, send } = create();
    notifier.complete("session");
    expect(send).toHaveBeenCalledExactlyOnceWith("session", expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces pending completions for the same session and allows later turns", async () => {
    const { notifier, send } = create();
    notifier.complete("s1");
    notifier.complete("s1");
    notifier.complete("s2");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send.mock.calls.map(([sessionId]) => sessionId)).toEqual(["s1", "s2"]);
    notifier.complete("s1");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("retries only network errors with capped exponential backoff", async () => {
    const { notifier, send } = create(vi.fn().mockRejectedValue(new ApiNetworkError(new TypeError("fetch failed"))));
    notifier.complete("s1");
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]) {
      const before = send.mock.calls.length;
      notifier.complete("s1");
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(send).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(before + 1);
    }
  });

  it.each([0, 1001, 1002, 1003, 1005, -1, -14, 43101])("never retries a returned business code %s", async code => {
    const { notifier, send } = create(vi.fn().mockResolvedValue(code));
    notifier.complete("s1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    new ApiHttpError(401, "unauthorized"), new ApiHttpError(408, "request timeout"),
    new ApiHttpError(429, "too many requests"), new ApiHttpError(502, "bad gateway"),
    new SyntaxError("invalid JSON"), new Error("invalid response errcode"), new TypeError("invalid URL"),
  ])("never retries non-network failure %s", async error => {
    const { notifier, send } = create(vi.fn().mockRejectedValue(error));
    notifier.complete("s1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops retrying after success or a subsequent business failure", async () => {
    const { notifier, send } = create(vi.fn()
      .mockRejectedValueOnce(new ApiNetworkError(new Error("network down")))
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new ApiNetworkError(new Error("network down")))
      .mockResolvedValueOnce(1005));
    notifier.complete("s1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).toHaveBeenCalledTimes(2);
    notifier.complete("s2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels retries and in-flight requests and ignores late results after a clear", async () => {
    const response = deferred<number>();
    const send = vi.fn().mockRejectedValueOnce(new ApiNetworkError(new Error("network down")))
      .mockReturnValueOnce(response.promise).mockResolvedValue(0);
    const { notifier } = create(send);
    notifier.complete("retry");
    notifier.complete("sending");
    notifier.complete("waiting");
    await vi.advanceTimersByTimeAsync(0);
    const signal = send.mock.calls[1][1] as AbortSignal;
    notifier.clear();
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    notifier.complete("sending");
    response.resolve(1005);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send.mock.calls.map(([sessionId]) => sessionId)).toEqual(["retry", "sending", "waiting", "sending"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels only the disabled session", async () => {
    const pending = deferred<number>();
    const { notifier, send } = create(vi.fn(() => pending.promise));
    notifier.complete("s1");
    notifier.complete("s2");
    notifier.cancel("s1");
    expect(send.mock.calls[0][1].aborted).toBe(true);
    expect(send.mock.calls[1][1].aborted).toBe(false);
    pending.resolve(0);
    await vi.advanceTimersByTimeAsync(0);
  });
});
