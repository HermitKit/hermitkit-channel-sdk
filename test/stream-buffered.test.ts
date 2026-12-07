import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncStreamReq, SyncStreamResp } from "../src/api/types.js";

const mocks = vi.hoisted(() => ({
  init: vi.fn(), sync: vi.fn(), gen: vi.fn(), message: vi.fn(), signal: vi.fn(),
}));

vi.mock("../src/api/api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/api/api.js")>(),
  initStream: mocks.init, syncStream: mocks.sync, genMessageIdWithCliId: mocks.gen,
}));
vi.mock("../src/auth/accounts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/auth/accounts.js")>(),
  getOrCreateDeviceId: () => "test-device",
}));
vi.mock("../src/messaging/send.js", () => ({
  sendMessageHermitKit: mocks.message, sendStreamSignalHermitKit: mocks.signal,
}));
vi.mock("../src/util/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), trace: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { createHermitKitClient } from "../src/client.js";
import { MessageItemType, StreamAction } from "../src/api/types.js";
import { HermitKitStreamSession } from "../src/streaming/session.js";
import { HermitKitStreamSender } from "../src/streaming/stream.js";
import { getActiveStreamContext } from "../src/streaming/active-stream-context.js";

const ok: SyncStreamResp = { base_response: { ret: 0 } };
const options = {
  baseUrl: "https://example.invalid", token: "test-token", accountId: "bot",
  sessionId: "session-1", contextClearDelayMs: 0,
};
const requests = (): SyncStreamReq[] => mocks.sync.mock.calls.map(([p]) => p.body);
const dataRequests = () => requests().filter(p => !p.abort_info && !p.end_up_piece_seq);
const decode = (req: SyncStreamReq) => (req.up_piece_list ?? []).map(piece =>
  JSON.parse(Buffer.from(piece.piece_data!, "base64").toString("utf8")) as Record<string, any>);
const frames = () => dataRequests().flatMap(decode);
const pump = () => vi.advanceTimersByTimeAsync(0);

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function session(persist: "auto" | "manual" = "auto") {
  const result = new HermitKitStreamSession({ ...options, buffered: true, persist }, "user");
  await result.start();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  let nextId = 100n;
  mocks.gen.mockImplementation(async () => nextId++);
  mocks.init.mockResolvedValue({ base_response: { ret: 0 }, stream_ticket: "test-ticket" });
  mocks.sync.mockResolvedValue(ok);
  mocks.message.mockResolvedValue({ messageId: "message" });
  mocks.signal.mockResolvedValue({ messageId: "signal" });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("buffered stream sessions", () => {
  it.each(["result", "thinking"] as const)("flushes %s at 40 Unicode code points and closes the remainder", async kind => {
    const stream = await session();
    const send = kind === "result" ? stream.sendResult.bind(stream) : stream.sendThinking.bind(stream);
    const text = "😀".repeat(41);
    await send("😀".repeat(39));
    await pump();
    expect(frames()).toHaveLength(0);
    await send(text);
    await pump();
    expect(frames()).toMatchObject([{ kind, phase: "start", delta: "😀".repeat(40) }]);
    await stream.end();
    expect(frames().map(f => f.delta).filter(Boolean).join("")).toBe(text);
    expect(frames().at(-1)).toMatchObject({ kind, phase: "end", full: text });
    expect(mocks.message).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: "session-1", messageId: 101n,
      item: kind === "result"
        ? { type: MessageItemType.TEXT, text_item: { text } }
        : { type: MessageItemType.THINKING, thinking_item: { text } },
    }));
  });

  it.each(["result", "thinking"] as const)("flushes short %s after 100ms without resetting the deadline", async kind => {
    const stream = await session();
    const send = kind === "result" ? stream.sendResult.bind(stream) : stream.sendThinking.bind(stream);
    await send("😀".repeat(38));
    await vi.advanceTimersByTimeAsync(99);
    expect(mocks.sync).not.toHaveBeenCalled();
    await send("😀".repeat(39));
    await vi.advanceTimersByTimeAsync(1);
    expect(frames()).toMatchObject([{ kind, phase: "start", delta: "😀".repeat(39) }]);
    await stream.end();
  });

  it("returns after enqueueing while a network write is blocked, then batches the backlog in order", async () => {
    const stream = await session();
    const gate = deferred<SyncStreamResp>();
    mocks.sync.mockImplementationOnce(() => gate.promise);
    await stream.sendResult("x".repeat(40));
    await pump();
    expect(mocks.sync).toHaveBeenCalledOnce();
    for (let count = 2; count <= 25; count++) await stream.sendResult("x".repeat(count * 40));
    expect(mocks.sync).toHaveBeenCalledOnce();
    let finished = false;
    const finish = stream.end().then(() => { finished = true; });
    await pump();
    expect(finished).toBe(false);
    expect(mocks.message).not.toHaveBeenCalled();
    gate.resolve(ok);
    await finish;
    expect(dataRequests().some(req => req.up_piece_list!.length > 1)).toBe(true);
    expect(dataRequests().every(req => req.up_piece_list!.length <= 10)).toBe(true);
    expect(frames().map(f => f.delta ?? "").join("")).toBe("x".repeat(1000));
    const seqs = requests().flatMap(req => req.up_piece_list!.map(piece => piece.piece_seq));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(new Set(frames().map(f => f.client_id)).size).toBe(1);
  });

  it("sends a 2,000-character backlog with bounded batches and one request in flight", async () => {
    const stream = await session();
    let active = 0, maxActive = 0;
    mocks.sync.mockImplementation(async () => {
      active++; maxActive = Math.max(active, maxActive);
      await new Promise(resolve => setTimeout(resolve, 80));
      active--;
      return ok;
    });
    for (let count = 1; count <= 100; count++) await stream.sendResult("文".repeat(count * 20));
    const finish = stream.end();
    await vi.runAllTimersAsync();
    await finish;
    expect(dataRequests().length).toBeLessThanOrEqual(7);
    expect(maxActive).toBe(1);
    expect(frames().filter(f => f.phase !== "end").every(f => Array.from(f.delta).length === 40)).toBe(true);
    expect(frames().map(f => f.delta ?? "").join("")).toBe("文".repeat(2000));
    expect(frames().at(-1)?.full).toBe("文".repeat(2000));
  });

  it("flushes short text before kind and tool boundaries, with complete persistent nodes", async () => {
    const stream = await session();
    await stream.sendThinking("thought");
    await stream.sendResult("first answer");
    await stream.sendToolCallStart({ toolName: "shell", toolCallId: "call-1", args: { cmd: "pwd" } });
    await stream.sendToolCallResult({ toolCallId: "call-1", result: "ok" });
    await stream.sendResult("last answer");
    await stream.end();
    expect(frames().map(f => [f.kind, f.phase, f.delta ?? f.full])).toEqual([
      ["thinking", "start", "thought"], ["thinking", "end", "thought"],
      ["result", "start", "first answer"], ["result", "end", "first answer"],
      ["tool_call_start", undefined, undefined], ["tool_call_result", undefined, undefined],
      ["result", "start", "last answer"], ["result", "end", "last answer"],
    ]);
    const saved = mocks.message.mock.calls.map(([p]) => p);
    expect(saved.map(p => p.item.type)).toEqual([
      MessageItemType.THINKING, MessageItemType.TEXT, MessageItemType.TOOL_CALL_START,
      MessageItemType.TOOL_CALL_RESULT, MessageItemType.TEXT,
    ]);
    expect(saved.filter(p => p.item.type === MessageItemType.TEXT).map(p => p.item.text_item.text).sort())
      .toEqual(["first answer", "last answer"]);
    expect(saved).toHaveLength(5);
    expect(saved.every(p => p.rootId === stream.rootId && p.sessionId === "session-1")).toBe(true);
  });

  it("waits for node persistence at end:true and also when end() is called concurrently", async () => {
    const stream = await session();
    const gate = deferred<{ messageId: string }>();
    mocks.message.mockReturnValueOnce(gate.promise);
    let nodeDone = false, streamDone = false;
    const close = stream.sendResult("short", { end: true }).then(() => { nodeDone = true; });
    const finish = stream.end().then(() => { streamDone = true; });
    await pump();
    expect(mocks.message).toHaveBeenCalledOnce();
    expect(nodeDone).toBe(false);
    expect(streamDone).toBe(false);
    expect(requests().some(req => req.end_up_piece_seq)).toBe(false);
    gate.resolve({ messageId: "saved" });
    await Promise.all([close, finish]);
    expect(nodeDone && streamDone).toBe(true);
    expect(mocks.message).toHaveBeenCalledOnce();
  });

  it("flushes buffered text before messages attached through the active stream pipeline", async () => {
    const stream = await session();
    await stream.sendResult("short answer");
    const active = getActiveStreamContext("bot", "user", "session-1")!;
    active.pipeline.push({
      kind: "result", phase: "start", delta: "external text", client_id: "external-text", root_id: stream.rootId,
    });
    active.pipeline.push({
      kind: "result", phase: "end", full: "external text", client_id: "external-text", root_id: stream.rootId,
    });
    active.pipeline.push({
      kind: "media", client_id: "external-media", root_id: stream.rootId,
      type: MessageItemType.IMAGE, size: 10,
    });
    await stream.end();
    expect(frames().map(f => [f.kind, f.phase])).toEqual([
      ["result", "start"], ["result", "end"], ["result", "start"], ["result", "end"], ["media", undefined],
    ]);
    expect(frames()[0].delta).toBe("short answer");
    expect(mocks.message).toHaveBeenCalledOnce();
  });

  it("keeps manual persistence explicit and uses the caller's history client_id", async () => {
    const stream = await session("manual");
    await stream.sendThinking("thought");
    await stream.sendResult("answer");
    await pump();
    expect(mocks.message).not.toHaveBeenCalled();
    await stream.persistItem({ clientId: "history:answer", item: { type: 1, text_item: { text: "answer" } } });
    await stream.end();
    expect(mocks.message).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      clientId: "history:answer", rootId: stream.rootId, sessionId: "session-1",
    }));
    expect(frames().filter(f => f.phase === "end").map(f => f.full)).toEqual(["thought", "answer"]);
  });

  it("honors the byte budget when batching large tool results", async () => {
    const stream = await session("manual");
    for (let i = 0; i < 4; i++) await stream.sendToolCallResult({ toolCallId: String(i), result: "x".repeat(8000) });
    await stream.end();
    expect(frames()).toHaveLength(4);
    expect(dataRequests().every(req => req.up_piece_list!.length === 1)).toBe(true);
  });

  it("does not persist a manual history item if abort occurs during its id lookup", async () => {
    const stream = await session("manual");
    const id = deferred<bigint>();
    mocks.gen.mockReturnValueOnce(id.promise);
    const write = stream.persistItem({ clientId: "history:old-binding", item: { type: 1, text_item: { text: "old answer" } } })
      .catch((error: unknown) => error);
    await pump();
    expect(mocks.gen).toHaveBeenLastCalledWith(expect.objectContaining({ cliId: "history:old-binding" }));
    await stream.abort("binding changed");
    id.resolve(101n);
    await expect(write).resolves.toBeInstanceOf(Error);
    expect(mocks.message).not.toHaveBeenCalled();
  });

  it("retries a failed batch with identical seqs and surfaces permanent background failures", async () => {
    const stream = await session();
    mocks.sync.mockRejectedValueOnce(new Error("temporary failure"));
    await stream.sendResult("x".repeat(45), { end: true });
    const sent = dataRequests();
    expect(sent[0].up_piece_list).toEqual(sent[1].up_piece_list);
    expect(mocks.message).toHaveBeenCalledOnce();
    await stream.end();

    mocks.sync.mockClear();
    const broken = await session();
    mocks.sync.mockImplementation(async ({ body }: { body: SyncStreamReq }) => {
      if (body.abort_info) return ok;
      throw new Error("network down");
    });
    await broken.sendResult("x".repeat(40));
    await pump();
    await expect(broken.sendResult("x".repeat(41))).rejects.toThrow("network down");
    await expect(broken.end()).rejects.toThrow("network down");
    expect(getActiveStreamContext("bot", "user", "session-1")).toBeUndefined();
    expect(dataRequests()).toHaveLength(3);
    expect(dataRequests()[0].up_piece_list).toEqual(dataRequests()[2].up_piece_list);
    expect(mocks.signal).toHaveBeenLastCalledWith(expect.objectContaining({
      streamItem: expect.objectContaining({ action: StreamAction.END }),
    }));
    const calls = mocks.sync.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.sync).toHaveBeenCalledTimes(calls);
  });

  it("reports final persistence failures instead of silently finishing", async () => {
    const stream = await session();
    mocks.message.mockRejectedValue(new Error("KV unavailable"));
    await stream.sendResult("short");
    await expect(stream.end()).rejects.toThrow("KV unavailable");
    expect(mocks.signal).toHaveBeenLastCalledWith(expect.objectContaining({
      streamItem: expect.objectContaining({ action: StreamAction.END }),
    }));
  });

  it("cancels timers on abort and does not send data after an in-flight id lookup completes", async () => {
    const stream = await session();
    const id = deferred<bigint>();
    mocks.gen.mockReturnValueOnce(id.promise);
    await stream.sendThinking("x".repeat(40));
    await stream.sendThinking("x".repeat(41));
    await pump();
    await stream.abort("cancelled");
    expect(getActiveStreamContext("bot", "user", "session-1")).toBeUndefined();
    id.resolve(101n);
    await vi.advanceTimersByTimeAsync(1000);
    expect(dataRequests()).toHaveLength(0);
    expect(mocks.message).not.toHaveBeenCalled();
    await expect(stream.sendResult("late")).rejects.toThrow("already ended");
  });

  it("uses the authoritative final full value without appending a corrected snapshot as a delta", async () => {
    const stream = await session();
    await stream.sendResult("a".repeat(40));
    await pump();
    await stream.sendResult("a corrected answer", { end: true });
    await stream.end();
    expect(frames().filter(f => f.delta !== undefined).map(f => f.delta)).toEqual(["a".repeat(40)]);
    expect(frames().at(-1)).toMatchObject({ phase: "end", full: "a corrected answer" });
    expect(mocks.message).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: { type: MessageItemType.TEXT, text_item: { text: "a corrected answer" } },
    }));
  });

  it("can abort while end() is draining, without persisting late data or publishing END twice", async () => {
    const stream = await session();
    const gate = deferred<SyncStreamResp>();
    mocks.sync.mockReturnValueOnce(gate.promise);
    await stream.sendResult("x".repeat(40));
    await pump();
    const finish = stream.end();
    await pump();
    await stream.abort("cancel during drain");
    gate.resolve(ok);
    await finish;
    expect(mocks.message).not.toHaveBeenCalled();
    expect(mocks.signal.mock.calls.filter(([p]) => p.streamItem.action === StreamAction.END)).toHaveLength(1);
    expect(requests().some(req => req.abort_info)).toBe(true);
    expect(requests().some(req => req.end_up_piece_seq && !req.abort_info)).toBe(false);
  });

  it("forwards buffered through the public client facade", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-buffered-client-"));
    try {
      const client = createHermitKitClient({ token: "test-token", accountId: "bot", stateDir });
      const stream = await client.createStream("user", { buffered: true, contextClearDelayMs: 0 });
      await stream.sendResult("short");
      expect(mocks.sync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(frames()).toMatchObject([{ kind: "result", phase: "start", delta: "short" }]);
      await stream.end();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("keeps legacy updates immediate and waiting for the network when buffered is omitted", async () => {
    const stream = new HermitKitStreamSession(options, "user");
    await stream.start();
    const gate = deferred<SyncStreamResp>();
    mocks.sync.mockReturnValueOnce(gate.promise);
    let sent = false;
    const write = stream.sendResult("a").then(() => { sent = true; });
    await pump();
    expect(dataRequests()).toHaveLength(1);
    expect(sent).toBe(false);
    gate.resolve(ok);
    await write;
    await stream.sendResult("ab", { end: true });
    await stream.end();
    expect(frames().map(f => f.delta).filter(Boolean)).toEqual(["a", "b"]);
    expect(dataRequests().every(req => req.up_piece_list!.length === 1)).toBe(true);
  });
});

describe("stream sender batch sequence recovery", () => {
  it.each(["next piece", "end"])("keeps pending seqs unique when recovery is followed by %s", async next => {
    const sender = new HermitKitStreamSender(options);
    await sender.init();
    const first = { kind: "result" as const, phase: "start" as const, client_id: "answer", root_id: 100n, delta: "a" };
    mocks.sync.mockRejectedValueOnce(new Error("connection reset"));
    await expect(sender.sendPieces([first, { ...first, phase: "update", delta: "b" }])).rejects.toThrow("connection reset");
    if (next === "end") await sender.end();
    else await sender.sendPiece({ ...first, phase: "update", delta: "c" });
    expect(requests()[1].up_piece_list!.map(piece => piece.piece_seq)).toEqual([1, 2, 3]);
    expect(requests()[1].up_piece_list!.slice(0, 2)).toEqual(requests()[0].up_piece_list);
  });
});
