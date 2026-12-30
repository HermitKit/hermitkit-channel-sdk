import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  gen: vi.fn(), message: vi.fn(), signal: vi.fn(), piece: vi.fn(), senderEnd: vi.fn(),
}));

vi.mock("../src/api/api.js", async original => ({
  ...await original<typeof import("../src/api/api.js")>(),
  genMessageIdWithCliId: mocks.gen,
}));
vi.mock("../src/messaging/send.js", () => ({
  sendMessageHermitKit: mocks.message, sendStreamSignalHermitKit: mocks.signal,
}));
vi.mock("../src/streaming/stream.js", () => ({
  HermitKitStreamSender: class {
    readonly streamId = "stream";
    readonly ticket = "stream-ticket";
    isEnded = false;
    async init() {}
    async sendPiece(piece: unknown) { await mocks.piece(piece); return {}; }
    async sendPieces(pieces: unknown[]) { await mocks.piece(pieces); return {}; }
    async end() { await mocks.senderEnd(); this.isEnded = true; return {}; }
    async abort() { this.isEnded = true; return {}; }
  },
}));

import { createHermitKitClient, type HermitKitClient } from "../src/client.js";
import { StreamAction } from "../src/api/types.js";
import { CONTROL_SESSION_ID } from "../src/session/binding-store.js";
import { configureStateDir } from "../src/storage/state-dir.js";
import * as qrLogin from "../src/auth/login-qr.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

describe("explicit turn completion and offline notifications", () => {
  let stateDir: string;
  let fetch: ReturnType<typeof vi.fn>;
  const clients: HermitKitClient[] = [];
  const create = () => {
    const client = createHermitKitClient({
      stateDir, token: "old-token", accountId: "bot", routeTag: "995",
      baseUrl: "https://message.test", appBaseUrl: "https://app.test",
    });
    clients.push(client);
    return client;
  };
  const controlMessage = (client: HermitKitClient, text = JSON.stringify({ action: "sync_heat" })) =>
    client.debugControlMessage({ from: "user", text });
  const stream = (client: HermitKitClient, sessionId: string, buffered = true) =>
    client.createStream("user", { sessionId, buffered, persist: "manual", contextClearDelayMs: 0 });
  const relogin = async (client: HermitKitClient) => {
    vi.spyOn(qrLogin, "waitForHermitKitLogin").mockResolvedValue({
      connected: true, message: "connected", accountId: "bot", botToken: "new-token", userId: "new-user",
    });
    await client.loginWithQrWait("qr-session");
  };

  beforeEach(() => {
    vi.stubEnv("GROUP_KEY", undefined);
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.resetAllMocks();
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-complete-"));
    let nextId = 1n;
    mocks.gen.mockImplementation(async () => nextId++);
    mocks.message.mockResolvedValue({ messageId: "message" });
    mocks.signal.mockResolvedValue({ messageId: "signal" });
    mocks.piece.mockResolvedValue({});
    mocks.senderEnd.mockResolvedValue({});
    fetch = vi.fn(async () => new Response('{"errcode":0,"data":{}}'));
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    configureStateDir(undefined);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it.each([false, true])("reports only after explicit completion, without registering a trigger (buffered=%s)", async buffered => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const reply = await stream(client, sessionId, buffered);
    await reply.sendThinking("thinking", { end: true });
    await reply.sendToolCallStart({ toolName: "shell", toolCallId: "call", args: {} });
    await reply.sendToolCallResult({ toolCallId: "call", result: "done" });
    await reply.sendResult("answer", { end: true });
    expect(fetch).not.toHaveBeenCalled();

    const endSignal = deferred<{ messageId: string }>();
    mocks.signal.mockImplementationOnce(() => endSignal.promise);
    const ending = reply.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.signal).toHaveBeenLastCalledWith(expect.objectContaining({
      streamItem: expect.objectContaining({ action: StreamAction.END }),
    }));
    expect(fetch).not.toHaveBeenCalled();
    endSignal.resolve({ messageId: "end" });
    await ending;
    await reply.end();
    expect(fetch).not.toHaveBeenCalled();

    client.completeTurn("user", { sessionId });
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://app.test/ilink/ilinkapp/weclaw/mini/WeClawSessionComplete", expect.objectContaining({
        body: JSON.stringify({ session_id: sessionId }),
        headers: expect.objectContaining({ Authorization: "Bearer old-token", AuthorizationType: "ilink_bot_token", SKRouteTag: "995" }),
      }),
    );
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns immediately without waiting for HTTP", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const response = deferred<Response>();
    fetch.mockReturnValueOnce(response.promise);
    expect(client.completeTurn("user", { sessionId })).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    response.resolve(new Response('{"errcode":0}'));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("reports immediately after a control message", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    await controlMessage(client);
    expect(client.completeTurn("user", { sessionId })).toBeUndefined();
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
  });

  it.each([
    JSON.stringify({ action: "sync_heat" }), JSON.stringify({ action: "list_session" }),
    JSON.stringify({ action: "future_command" }), "not-json",
  ])("keeps an in-flight report on cmd_session message: %j", async text => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const response = deferred<Response>();
    fetch.mockReturnValueOnce(response.promise);
    client.completeTurn("user", { sessionId });
    const signal = fetch.mock.calls[0][1].signal as AbortSignal;
    await controlMessage(client, text);
    expect(client.lastSyncHeartbeatAt).toBeUndefined();
    expect(signal.aborted).toBe(false);
    response.resolve(new Response('{"errcode":0}'));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps network retries when new control messages arrive", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    fetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    await controlMessage(client);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["stop", "relogin", "disable"])("cancels pending retries on %s", async action => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    fetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    const before = fetch.mock.calls.length;
    if (action === "stop") await client.stop();
    else if (action === "relogin") await relogin(client);
    else await client.disableSessionId("local");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(before);
  });

  it("uses the new binding and token after re-login; ending an old stream never reports a turn", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const old = await stream(client, sessionId);
    await controlMessage(client);
    client.completeTurn("user", { sessionId });
    await relogin(client);
    expect(client.lastSyncHeartbeatAt).toBeUndefined();
    await old.end();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockClear();
    await client.sendText("user", "new answer", { sessionId });
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({
      body: JSON.stringify({ session_id: sessionId }), headers: expect.objectContaining({ Authorization: "Bearer new-token" }),
    }));
  });

  it("does not report when a reply is aborted or its END signal fails", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const aborted = await stream(client, sessionId);
    await aborted.sendResult("partial");
    await aborted.abort("cancelled");
    await aborted.end();
    const brokenEnd = await stream(client, sessionId);
    mocks.signal.mockRejectedValueOnce(new Error("END failed"));
    await expect(brokenEnd.end()).rejects.toThrow("END failed");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not report when reply pieces failed (buffered=%s)", async buffered => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    const reply = await stream(client, sessionId, buffered);
    mocks.piece.mockRejectedValue(new Error("piece failed"));
    if (buffered) {
      await expect(reply.sendResult("answer", { end: true })).rejects.toThrow("piece failed");
      await expect(reply.end()).rejects.toThrow("piece failed");
    } else {
      await reply.sendResult("answer", { end: true });
      await reply.end();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("supports a delivered text fallback after stream initialization fails", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    mocks.signal.mockRejectedValueOnce(new Error("START failed"));
    await expect(stream(client, sessionId)).rejects.toThrow("START failed");
    await client.sendText("user", "final answer", { sessionId });
    expect(fetch).not.toHaveBeenCalled();
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("waits for the whole turn with multiple streams and final ordinary text", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    for (const text of ["intermediate", "final"]) {
      const reply = await stream(client, sessionId);
      await reply.sendResult(text, { end: true });
      await reply.end();
    }
    await client.sendText("user", "attachment summary", { sessionId });
    expect(fetch).not.toHaveBeenCalled();
    client.completeTurn("user", { sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("does not report failed ordinary text delivery", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    mocks.message.mockRejectedValueOnce(new Error("send failed"));
    await expect(client.sendText("user", "answer", { sessionId })).rejects.toThrow("send failed");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects empty recipients, local ids, control ids, unknown and disabled sessions", async () => {
    const client = create();
    const sessionId = await client.enableSessionId("local");
    expect(() => client.completeTurn(" ", { sessionId })).toThrow("to must not be empty");
    for (const invalid of ["", " ", CONTROL_SESSION_ID, "local", "unknown"]) {
      expect(() => client.completeTurn("user", { sessionId: invalid })).toThrow();
    }
    await client.disableSessionId("local");
    expect(() => client.completeTurn("user", { sessionId })).toThrow("sessionId is not bound or is disabled");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns unknown_cmd for the removed tasknotify action", async () => {
    const client = create();
    const result = await client.debugControlMessage({
      from: "user", text: JSON.stringify({ action: "tasknotify", sessionid: "session", ticket: "ticket" }),
    });
    expect(result.outbound).toHaveLength(1);
    expect(JSON.parse(result.outbound[0].text)).toEqual({ action: "tasknotify_resp", ret: 1002, errmsg: "unknown_cmd" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
