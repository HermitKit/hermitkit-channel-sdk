import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pieces: [] as Array<Record<string, unknown>>,
  genMessageId: vi.fn(),
  sendMessage: vi.fn(),
  sendSignal: vi.fn(),
  senderEnd: vi.fn(),
  senderAbort: vi.fn(),
}));

vi.mock("../src/api/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/api.js")>();
  return { ...actual, genMessageIdWithCliId: mocks.genMessageId };
});

vi.mock("../src/messaging/send.js", () => ({
  sendMessageHermitKit: mocks.sendMessage,
  sendStreamSignalHermitKit: mocks.sendSignal,
}));

vi.mock("../src/streaming/stream.js", () => ({
  HermitKitStreamSender: class {
    readonly streamId = "stream-1";
    readonly ticket = "ticket-1";
    isEnded = false;
    async init() {}
    async sendPiece(piece: Record<string, unknown>) {
      mocks.pieces.push(piece);
      return {};
    }
    async end() {
      this.isEnded = true;
      mocks.senderEnd();
      return {};
    }
    async abort(reason?: string) {
      this.isEnded = true;
      mocks.senderAbort(reason);
      return {};
    }
  },
}));

import { MessageItemType, StreamAction } from "../src/api/types.js";
import { HermitKitStreamSession } from "../src/streaming/session.js";

describe("HermitKitStreamSession", () => {
  beforeEach(() => {
    let nextId = 100n;
    mocks.genMessageId.mockImplementation(async () => nextId++);
    mocks.sendMessage.mockResolvedValue({ messageId: "cid" });
    mocks.sendSignal.mockResolvedValue({ messageId: "signal" });
    mocks.pieces.length = 0;
    vi.clearAllMocks();
  });

  it("sends START, incremental result pieces, one final TEXT, and END", async () => {
    const session = new HermitKitStreamSession({
      baseUrl: "https://example.invalid",
      token: "token",
      accountId: "bot",
      contextToken: "ctx",
      sessionId: "session-1",
      contextClearDelayMs: 0,
    }, "user");

    await session.start();
    await session.sendResult("hel");
    await session.sendResult("hello", { end: true });
    await session.end();

    expect(mocks.sendSignal).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ streamItem: expect.objectContaining({ action: StreamAction.START }) }),
    );
    expect(mocks.sendSignal).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ sessionId: "session-1" }),
    );
    expect(mocks.sendSignal).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        streamItem: expect.objectContaining({ action: StreamAction.END }),
      }),
    );
    expect(mocks.pieces.map((piece) => ({
      kind: piece.kind,
      phase: piece.phase,
      delta: piece.delta,
      full: piece.full,
    }))).toEqual([
      { kind: "result", phase: "start", delta: "hel", full: undefined },
      { kind: "result", phase: "update", delta: "lo", full: undefined },
      { kind: "result", phase: "end", delta: undefined, full: "hello" },
    ]);
    const finalTextCalls = mocks.sendMessage.mock.calls.filter(
      ([params]) => params.item?.type === MessageItemType.TEXT,
    );
    expect(finalTextCalls).toHaveLength(1);
    expect(finalTextCalls[0][0].item.text_item.text).toBe("hello");
    expect(finalTextCalls[0][0].sessionId).toBe("session-1");
    expect(mocks.sendMessage.mock.calls.every(([params]) => params.sessionId === "session-1")).toBe(true);
    expect(mocks.senderEnd).toHaveBeenCalledOnce();
  });

  it("publishes END after an abort", async () => {
    const session = new HermitKitStreamSession({
      baseUrl: "https://example.invalid",
      token: "token",
      accountId: "bot",
      contextClearDelayMs: 0,
    }, "user");

    await session.start();
    await session.abort("cancelled");

    expect(mocks.senderAbort).toHaveBeenCalledWith("cancelled");
    expect(mocks.sendSignal).toHaveBeenLastCalledWith(
      expect.objectContaining({ streamItem: expect.objectContaining({ action: StreamAction.END }) }),
    );
  });

  it("in manual persist mode streams pieces only and persists items under caller client_ids", async () => {
    const session = new HermitKitStreamSession({
      baseUrl: "https://example.invalid",
      token: "token",
      accountId: "bot",
      sessionId: "session-1",
      contextClearDelayMs: 0,
      persist: "manual",
    }, "user");

    await session.start();
    await session.sendThinking("think", { end: true });
    await session.sendToolCallStart({ toolName: "shell", toolCallId: "call-1", args: { cmd: "ls" } });
    await session.sendToolCallResult({ toolCallId: "call-1", result: "ok" });
    await session.sendResult("hello", { end: true });

    // Pieces still stream in real time, but nothing reaches KV by itself.
    expect([...new Set(mocks.pieces.map((piece) => piece.kind))]).toEqual([
      "thinking", "tool_call_start", "tool_call_result", "result",
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    const { messageId } = await session.persistItem({
      clientId: "dsh:a1",
      item: { type: MessageItemType.TEXT, text_item: { text: "hello" } },
    });
    await session.end();

    expect(mocks.genMessageId).toHaveBeenLastCalledWith(expect.objectContaining({ cliId: "dsh:a1" }));
    expect(mocks.sendMessage).toHaveBeenCalledOnce();
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "dsh:a1",
      messageId,
      rootId: session.rootId,
      sessionId: "session-1",
      item: { type: MessageItemType.TEXT, text_item: { text: "hello" } },
    }));
    // end() must not auto-persist the already closed result either.
    expect(mocks.sendMessage.mock.calls).toHaveLength(1);
  });

  it("rejects persistItem with an empty client_id", async () => {
    const session = new HermitKitStreamSession({
      baseUrl: "https://example.invalid",
      token: "token",
      accountId: "bot",
      contextClearDelayMs: 0,
      persist: "manual",
    }, "user");
    await session.start();
    await expect(session.persistItem({ clientId: " ", item: { type: MessageItemType.TEXT } }))
      .rejects.toThrow("client_id");
  });
});
