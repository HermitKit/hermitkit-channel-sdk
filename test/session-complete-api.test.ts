import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiNetworkError, sessionComplete } from "../src/api/api.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("session completion HTTP request", () => {
  it("uses the AppSvr URL, bot headers and a session_id-only body", async () => {
    const fetch = vi.fn(async (_url: string, _options?: RequestInit) => new Response('{"errcode":0,"data":{}}'));
    vi.stubGlobal("fetch", fetch);
    expect(await sessionComplete({
      baseUrl: "https://app.example.test/base", token: "bot-token", body: { session_id: "session-1" },
    })).toBe(0);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe("https://app.example.test/ilink/ilinkapp/weclaw/mini/WeClawSessionComplete");
    expect(options).toMatchObject({ method: "POST", headers: {
      AuthorizationType: "ilink_bot_token", Authorization: "Bearer bot-token", "Content-Type": "application/json",
    } });
    expect(JSON.parse(String(options?.body))).toEqual({ session_id: "session-1" });
  });

  it.each([0, 1001, 1002, 1003, 1005, -1, -14, 43101])("preserves server errcode %s", async errcode => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ errcode }))));
    await expect(sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } })).resolves.toBe(errcode);
  });

  it.each(["", "{}", "null", "[]", '{"errcode":"0"}', '{"errcode":0.5}', "invalid JSON"])(
    "does not classify an invalid response as a network failure: %s", async raw => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(raw)));
      const request = sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } });
      await expect(request).rejects.toBeInstanceOf(Error);
      await expect(request).rejects.not.toBeInstanceOf(ApiNetworkError);
    },
  );

  it.each([401, 408, 429, 500, 503])("preserves HTTP %s without treating it as a network failure", async status => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("server error", { status })));
    const request = sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } });
    await expect(request).rejects.toMatchObject({ status });
    await expect(request).rejects.not.toBeInstanceOf(ApiNetworkError);
  });

  it("classifies a failed fetch as a network failure and preserves its cause", async () => {
    const cause = new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(cause));
    await expect(sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } }))
      .rejects.toMatchObject({ name: "ApiNetworkError", cause });
  });

  it("classifies a failed response body read as a network failure", async () => {
    const response = new Response("body");
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("terminated"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    await expect(sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } }))
      .rejects.toBeInstanceOf(ApiNetworkError);
  });

  it("classifies a request timeout as a network failure", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    })));
    const request = sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" }, timeoutMs: 50 });
    const assertion = expect(request).rejects.toBeInstanceOf(ApiNetworkError);
    await vi.advanceTimersByTimeAsync(50);
    await assertion;
  });

  it("uses a one-second default timeout for queue admission", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
    })));
    const request = sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" } });
    const assertion = expect(request).rejects.toBeInstanceOf(ApiNetworkError);
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it("does not classify an invalid URL as a network failure", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const request = sessionComplete({ baseUrl: "invalid-url", body: { session_id: "session" } });
    await expect(request).rejects.not.toBeInstanceOf(ApiNetworkError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not send or retry an already cancelled request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    const request = sessionComplete({ baseUrl: "https://app.test", body: { session_id: "session" }, abortSignal: controller.signal });
    await expect(request).rejects.not.toBeInstanceOf(ApiNetworkError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
