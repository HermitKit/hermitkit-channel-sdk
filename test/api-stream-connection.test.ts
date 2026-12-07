import type { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface TestSocket extends EventEmitter {
  readyState: number;
  readonly sent: string[];
  open(): void;
  fail(error: Error): void;
  reply(content: object, index?: number): void;
}

const state = vi.hoisted(() => ({ sockets: [] as TestSocket[], constructorError: undefined as Error | undefined }));

vi.mock("../src/util/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: class extends EventEmitter {
      readyState = 0;
      readonly sent: string[] = [];

      constructor() {
        super();
        const error = state.constructorError;
        state.constructorError = undefined;
        if (error) throw error;
        state.sockets.push(this);
      }

      open(): void {
        this.readyState = 1;
        this.emit("open");
      }

      send(data: string): void {
        this.sent.push(data);
      }

      reply(content: object, index = 0): void {
        const { seq } = JSON.parse(this.sent[index]);
        this.emit("message", JSON.stringify({ seq, http: { statusCode: 200 }, content: JSON.stringify(content) }));
      }

      fail(error: Error): void {
        this.emit("error", error);
        this.readyState = 3;
        this.emit("close", 1006, Buffer.alloc(0));
      }

      close(): void {
        this.readyState = 3;
        this.emit("close", 1000, Buffer.alloc(0));
      }
    },
  };
});

import { closeStreamConnections, initStream } from "../src/api/api.js";

const params = { baseUrl: "https://example.test", accountId: "bot", body: { client_stream_id: "stream-1" } };
const tlsError = () => Object.assign(new Error("write EPROTO: SSL routines:wrong version number"), { code: "EPROTO" });

beforeEach(() => {
  vi.useFakeTimers();
  state.sockets.length = 0;
  state.constructorError = undefined;
});

afterEach(() => {
  closeStreamConnections();
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function socket(index: number): Promise<TestSocket> {
  await vi.waitFor(() => expect(state.sockets).toHaveLength(index + 1));
  return state.sockets[index];
}

describe("stream WebSocket connection failures", () => {
  it("returns an initial TLS failure to the caller without an unhandled rejection", async () => {
    const error = tlsError();
    const result = initStream(params).catch((cause: unknown) => cause);
    (await socket(0)).fail(error);
    await expect(result).resolves.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("retries after a failed background reconnect and shares the restored connection", async () => {
    const initial = initStream(params);
    const first = await socket(0);
    first.open();
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.reply({ stream_ticket: "initial-ticket" });
    await expect(initial).resolves.toMatchObject({ stream_ticket: "initial-ticket" });

    first.fail(new Error("connection reset"));
    await vi.advanceTimersByTimeAsync(1_000);
    (await socket(1)).fail(tlsError());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    const recovered = await socket(2);
    const retry = initStream(params);
    recovered.open();
    await vi.waitFor(() => expect(recovered.sent).toHaveLength(1));
    recovered.reply({ stream_ticket: "recovered-ticket" });
    await expect(retry).resolves.toMatchObject({ stream_ticket: "recovered-ticket" });
    expect(state.sockets).toHaveLength(3);
  });

  it("rejects concurrent callers once and lets the next request create a fresh connection", async () => {
    const error = tlsError();
    const first = initStream(params).catch((cause: unknown) => cause);
    const second = initStream(params).catch((cause: unknown) => cause);
    (await socket(0)).fail(error);
    await expect(Promise.all([first, second])).resolves.toEqual([error, error]);
    await vi.advanceTimersByTimeAsync(0);

    const retry = initStream(params);
    const recovered = await socket(1);
    recovered.open();
    await vi.waitFor(() => expect(recovered.sent).toHaveLength(1));
    recovered.reply({ stream_ticket: "retry-ticket" });
    await expect(retry).resolves.toMatchObject({ stream_ticket: "retry-ticket" });
  });

  it("allows a retry when constructing the socket throws", async () => {
    const error = new Error("socket construction failed");
    state.constructorError = error;
    await expect(initStream(params)).rejects.toBe(error);
    const retry = initStream(params);
    const recovered = await socket(0);
    recovered.open();
    await vi.waitFor(() => expect(recovered.sent).toHaveLength(1));
    recovered.reply({ stream_ticket: "retry-ticket" });
    await expect(retry).resolves.toMatchObject({ stream_ticket: "retry-ticket" });
  });
});
