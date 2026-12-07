import { afterEach, describe, expect, it, vi } from "vitest";
import { beat, getLastBeat } from "../src/api/api.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("heartbeat HTTP APIs", () => {
  it("posts bot presence without a user id, and queries the bound userid using bot auth", async () => {
    const fetch = vi.fn(async (_url: string, _options?: RequestInit) =>
      new Response('{"errcode":0,"data":{"last_beat_ms":"1795000000123"}}'));
    vi.stubGlobal("fetch", fetch);
    const options = { baseUrl: "https://app.test/base", token: "bot-token" };
    expect(await beat(options)).toBe(0);
    expect(await getLastBeat({ ...options, body: { id: " bound-user " } })).toBe(1_795_000_000_123);
    expect(fetch.mock.calls.map(([url, init]) => ({ url, body: init?.body }))).toEqual([
      { url: "https://app.test/ilink/ilinkapp/weclaw/mini/WeClawBeat", body: "{}" },
      { url: "https://app.test/ilink/ilinkapp/weclaw/mini/WeClawGetLastBeat", body: '{"id":"bound-user"}' },
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(init).toMatchObject({ method: "POST", headers: {
        AuthorizationType: "ilink_bot_token", Authorization: "Bearer bot-token", "Content-Type": "application/json",
      } });
    }
  });

  it("accepts numeric server timestamps and distinguishes a missing record from an API failure", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response('{"errcode":0,"data":{"last_beat_ms":1795000000123}}'))
      .mockResolvedValueOnce(new Response('{"errcode":0,"data":{}}'))
      .mockResolvedValueOnce(new Response('{"errcode":1005,"data":{}}'))
      .mockResolvedValueOnce(new Response('{"errcode":1001}')));
    const options = { baseUrl: "https://app.test", body: { id: "user" } };
    await expect(getLastBeat(options)).resolves.toBe(1_795_000_000_123);
    await expect(getLastBeat(options)).resolves.toBeUndefined();
    await expect(getLastBeat(options)).rejects.toThrow("errcode=1005");
    await expect(beat(options)).resolves.toBe(1001);
  });

  it.each([null, "", "1795000000123.5", -1, 0, Number.MAX_SAFE_INTEGER + 1, true])(
    "rejects malformed or imprecise timestamps instead of treating them as online: %s", async last_beat_ms => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ errcode: 0, data: { last_beat_ms } }))));
      await expect(getLastBeat({ baseUrl: "https://app.test", body: { id: "user" } }))
        .rejects.toThrow("invalid last_beat_ms");
    },
  );

  it.each([beat, getLastBeat])("rejects a response without a valid errcode", async request => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    await expect(request({ baseUrl: "https://app.test", body: { id: "user" } })).rejects.toThrow("invalid response errcode");
  });

  it("rejects a missing userid without sending a request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(getLastBeat({ baseUrl: "https://app.test", body: { id: " " } })).rejects.toThrow("id is required");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([beat, getLastBeat])("aborts a slow heartbeat request after one second", async request => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })));
    const assertion = expect(request({ baseUrl: "https://app.test", body: { id: "user" } })).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });
});
