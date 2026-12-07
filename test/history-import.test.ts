import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildImportHistoryMsgsRequest,
  importHistoryMsgs,
  type ApiExchange,
} from "../src/api/api.js";
import type { ImportHistoryMessage } from "../src/api/types.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("history upload encoding", () => {
  it("sends gzip-compressed UTF-8 JSON as Base64 and builds the same replay body", async () => {
    const messages: ImportHistoryMessage[] = [{
      client_id: "dsh:历史-1",
      message_type: 2,
      create_time_ms: 1_792_382_400_123,
      item_list: [
        { type: 1, text_item: { text: "你好 🐚\n\"引号\" \\ $HOME" } },
        { type: 11, tool_call_start_item: { tool_name: "shell", tool_call_id: "tool-1", args_json: '{"command":"echo 你好"}' } },
      ],
    }];
    const original = structuredClone(messages);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"errcode":0}'));
    vi.stubGlobal("fetch", fetchMock);
    const exchanges: ApiExchange[] = [];
    const params = {
      baseUrl: "https://hermitkit.weixin.qq.com",
      token: "test-token",
      body: { session_id: "session-1", messages },
    };

    expect(await importHistoryMsgs({ ...params, onExchange: (exchange) => exchanges.push(exchange) })).toBe(0);

    const [url, init] = fetchMock.mock.calls[0];
    const body = String(init?.body);
    const payload = JSON.parse(body);
    expect(url).toBe("https://hermitkit.weixin.qq.com/ilink/ilinkapp/weclaw/mini/WeClawImportHistoryMsgsNew");
    expect(init?.method).toBe("POST");
    expect(payload).toEqual({
      session_id: "session-1",
      encoded: true,
      compression: "gzip",
      encoded_messages: expect.any(String),
    });
    expect(body).not.toContain("你好");
    expect(payload).not.toHaveProperty("messages");
    const compressed = Buffer.from(payload.encoded_messages, "base64");
    expect([...compressed.subarray(0, 3)]).toEqual([0x1f, 0x8b, 0x08]);
    expect(gunzipSync(compressed).toString("utf8")).toBe(JSON.stringify(original));
    expect(messages).toEqual(original);

    const replay = buildImportHistoryMsgsRequest(params);
    expect(replay.body).toBe(body);
    expect(replay.url).toBe(url);
    expect(replay.headers.Authorization).toBe("Bearer test-token");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      requestBytes: Buffer.byteLength(body, "utf8"),
      requestHeaders: { Authorization: "Bearer ***" },
      responseBody: '{"errcode":0}',
    });
  });

  it("encodes an empty array and returns AppSvr errors unchanged", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"errcode":1002}'));
    vi.stubGlobal("fetch", fetchMock);

    expect(await importHistoryMsgs({
      baseUrl: "https://example.test",
      body: { session_id: "session-empty", messages: [] },
    })).toBe(1002);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload).toEqual({
      session_id: "session-empty", encoded: true, compression: "gzip", encoded_messages: expect.any(String),
    });
    expect(gunzipSync(Buffer.from(payload.encoded_messages, "base64")).toString("utf8")).toBe("[]");
  });
});
