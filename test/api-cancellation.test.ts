import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiPostFetch, getUpdates, type ApiExchange } from "../src/api/api.js";

function outcome<T>(task: Promise<T>) {
  return task.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
}

function pendingFetch() {
  const fetch = vi.fn((_url: string, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function pendingBodyFetch() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(controller) { body = controller; } });
  const fetch = vi.fn(async (_url: string, options?: RequestInit) => {
    options?.signal?.addEventListener("abort", () => body.error(options.signal?.reason), { once: true });
    return new Response(stream);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, body };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("HTTP request cancellation", () => {
  it.each([undefined, new Error("binding changed")])("cancels a long poll without converting cancellation to an empty response (%s)", async (reason) => {
    const fetch = pendingFetch();
    const controller = new AbortController();
    const request = outcome(getUpdates({
      baseUrl: "https://example.invalid", get_updates_buf: "previous", abortSignal: controller.signal,
    }));
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect((await request).error).toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a POST without requiring a timeout and reports cancellation once", async () => {
    const fetch = pendingFetch();
    const controller = new AbortController();
    const exchanges: ApiExchange[] = [];
    const request = outcome(apiPostFetch({
      baseUrl: "https://example.invalid", endpoint: "/x", body: "{}", label: "x",
      abortSignal: controller.signal, onExchange: (exchange) => exchanges.push(exchange),
    }));
    controller.abort();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect((await request).error).toBe(controller.signal.reason);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].error).toBe("request cancelled");
  });

  it("does not send an already cancelled request", async () => {
    const fetch = pendingFetch();
    const controller = new AbortController();
    controller.abort();
    const request = outcome(getUpdates({ baseUrl: "https://example.invalid", abortSignal: controller.signal }));
    expect(fetch).not.toHaveBeenCalled();
    expect((await request).error).toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("continues to return an empty long poll on its own timeout", async () => {
    pendingFetch();
    const request = getUpdates({ baseUrl: "https://example.invalid", timeoutMs: 10, get_updates_buf: "previous" });
    await vi.advanceTimersByTimeAsync(10);
    await expect(request).resolves.toEqual({ ret: 0, msgs: [], get_updates_buf: "previous" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can cancel while reading the response body", async () => {
    const { fetch, body } = pendingBodyFetch();
    const controller = new AbortController();
    const request = outcome(getUpdates({ baseUrl: "https://example.invalid", abortSignal: controller.signal }));
    try {
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect((await request).error).toBe(controller.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      body.error(new Error("fixture cleanup"));
    }
  });

  it("keeps the timeout active until the response body finishes", async () => {
    const { fetch, body } = pendingBodyFetch();
    const request = outcome(getUpdates({ baseUrl: "https://example.invalid", timeoutMs: 10, get_updates_buf: "previous" }));
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect((await request).value).toEqual({ ret: 0, msgs: [], get_updates_buf: "previous" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      body.error(new Error("fixture cleanup"));
    }
  });
});
