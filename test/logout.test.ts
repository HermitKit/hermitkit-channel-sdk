import { createServer, type IncomingHttpHeaders } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logout } from "../src/api/api.js";

afterEach(() => { vi.unstubAllGlobals(); });

describe("bot logout HTTP request", () => {
  it.each(["", "   "])("rejects an empty userid before sending: %j", async userid => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(logout({ baseUrl: "https://app.test", token: "bot-token", body: { userid } })).rejects.toThrow("userid is required");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends the bound userid and bot credentials over HTTP to the logout endpoint", async () => {
    let received: { url?: string; method?: string; headers: IncomingHttpHeaders; body: string } | undefined;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      received = { url: request.url, method: request.method, headers: request.headers, body };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"errcode":0,"data":{}}');
    });
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test server address");
      await expect(logout({ baseUrl: `http://127.0.0.1:${address.port}/base`, token: "bot-token", body: { userid: "user-1" } })).resolves.toBe(0);
      expect(received).toMatchObject({
        url: "/ilink/ilinkapp/weclaw/mini/WeClawLogout", method: "POST", body: JSON.stringify({ userid: "user-1" }),
        headers: { authorizationtype: "ilink_bot_token", authorization: "Bearer bot-token", "content-type": "application/json" },
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); });
    }
  });

  it.each([1001, -14, -1])("preserves business error %s without retrying", async errcode => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ errcode })));
    vi.stubGlobal("fetch", fetch);
    await expect(logout({ baseUrl: "https://app.test", token: "bot-token", body: { userid: "user-1" } })).resolves.toBe(errcode);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["{}", "null", '{"errcode":"0"}', "invalid JSON"])("rejects a malformed response: %s", async body => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    await expect(logout({ baseUrl: "https://app.test", token: "bot-token", body: { userid: "user-1" } })).rejects.toBeInstanceOf(Error);
  });

  it("preserves HTTP errors without retrying", async () => {
    const fetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    await expect(logout({ baseUrl: "https://app.test", token: "bot-token", body: { userid: "user-1" } })).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not send an already aborted logout", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(logout({ baseUrl: "https://app.test", token: "bot-token", body: { userid: "user-1" }, abortSignal: controller.signal })).rejects.toBeInstanceOf(Error);
    expect(fetch).not.toHaveBeenCalled();
  });
});
