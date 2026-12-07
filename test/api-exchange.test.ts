import { afterEach, describe, expect, it, vi } from "vitest";
import { apiPostFetch, type ApiExchange } from "../src/api/api.js";
import { logger } from "../src/util/logger.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function capture(): { exchanges: ApiExchange[]; onExchange: (exchange: ApiExchange) => void } {
  const exchanges: ApiExchange[] = [];
  return { exchanges, onExchange: (exchange) => exchanges.push(exchange) };
}

describe("apiPostFetch onExchange", () => {
  it("reports the masked request and the raw response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"errcode":0}', {
      status: 200,
      headers: { "x-trace": "t1" },
    })));
    const { exchanges, onExchange } = capture();

    const text = await apiPostFetch({
      baseUrl: "https://example.test/base",
      endpoint: "ilink/x",
      body: '{"a":1}',
      token: "secret-token",
      label: "x",
      onExchange,
    });

    expect(text).toBe('{"errcode":0}');
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      method: "POST",
      url: "https://example.test/base/ilink/x",
      requestBytes: 7,
      status: 200,
      responseBody: '{"errcode":0}',
      responseHeaders: expect.objectContaining({ "x-trace": "t1" }),
    });
    expect(exchanges[0].requestHeaders.Authorization).toBe("Bearer ***");
    expect(JSON.stringify(exchanges[0])).not.toContain("secret-token");
  });

  it("reports once for an HTTP error before throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad gateway", { status: 502 })));
    const { exchanges, onExchange } = capture();

    await expect(apiPostFetch({ baseUrl: "https://example.test", endpoint: "x", body: "{}", label: "x", onExchange }))
      .rejects.toMatchObject({ status: 502, message: "x 502" });
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({ status: 502, responseBody: "bad gateway" });
    expect(exchanges[0].error).toBeUndefined();
  });

  it("logs sizes and status without recording request content or response tickets", async () => {
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const trace = vi.spyOn(logger, "trace").mockImplementation(() => {});
    const response = '{"typing_ticket":"synthetic-response-ticket"}';
    vi.stubGlobal("fetch", vi.fn(async () => new Response(response, { status: 200 })));

    const text = await apiPostFetch({
      baseUrl: "https://example.test",
      endpoint: "messages",
      body: '{"text":"synthetic-message-content"}',
      label: "messages",
    });

    expect(text).toBe(response);
    const logs = [...debug.mock.calls, ...trace.mock.calls].flat().join("\n");
    expect(logs).toContain("requestBytes=");
    expect(logs).toContain("status=200");
    expect(logs).not.toContain("synthetic-message-content");
    expect(logs).not.toContain("synthetic-response-ticket");
  });

  it("reports a network error without a status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }) });
    }));
    const { exchanges, onExchange } = capture();

    await expect(apiPostFetch({ baseUrl: "https://example.test", endpoint: "x", body: "{}", label: "x", onExchange }))
      .rejects.toThrow("fetch failed");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].status).toBeUndefined();
    expect(exchanges[0].error).toBe("TypeError: fetch failed (cause: ENOTFOUND getaddrinfo ENOTFOUND x)");
  });
});
