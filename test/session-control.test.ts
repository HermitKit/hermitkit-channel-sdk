import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CONTROL_SESSION_ID, SessionBindingStore } from "../src/session/binding-store.js";
import {
  HISTORY_UPLOAD_BATCH_BYTES,
  HISTORY_UPLOAD_BATCH_SIZE,
  SessionControlAction,
  SessionControlHandler,
  SessionControlRet,
  splitHistoryBatches,
  type SessionProvider,
} from "../src/session/control.js";
import type { ImportHistoryMessage } from "../src/api/types.js";
import { configureStateDir } from "../src/storage/state-dir.js";

describe("multi-session control", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-session-test-"));
    configureStateDir(stateDir);
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    configureStateDir(undefined);
  });

  it("persists bindings and does not generate an id on an unknown disable", () => {
    const store = new SessionBindingStore("bot-1");

    store.disable("local-1");
    expect(store.listBindings()).toEqual([]);

    const sessionId = store.enable("local-1");
    expect(sessionId).not.toBe(CONTROL_SESSION_ID);
    expect(store.getSessionId("local-1")).toBe(sessionId);

    store.disable("local-1");
    expect(store.getSessionId("local-1")).toBe("");

    const restored = new SessionBindingStore("bot-1");
    expect(restored.getBindingBySession(sessionId)).toEqual({
      localSessionId: "local-1",
      sessionId,
      enabled: false,
    });
    expect(restored.enable("local-1")).toBe(sessionId);
    expect(restored.getLocalSessionId(sessionId)).toBe("local-1");
  });

  it("lists only enabled sessions and hides local session ids", async () => {
    const store = new SessionBindingStore("bot-1");
    store.bind("local-active", "mini-active");
    store.bind("local-disabled", "mini-disabled");
    store.disable("local-disabled");

    const sendResponse = vi.fn(async (params: { text: string }) => undefined);
    const handler = new SessionControlHandler(
      store,
      {
        listSession: async () => [
          {
            localSessionId: "local-active",
            workDir: "/project/a",
            desc: "A",
            updateTime: 10,
            access: 1,
            blank: true,
            archived: false,
            origin: "user",
          },
          {
            localSessionId: "local-disabled",
            workDir: "/project/b",
            desc: "B",
            updateTime: 20,
            access: 2,
            archived: false,
            origin: "user",
          },
          {
            localSessionId: "local-unbound",
            workDir: "/project/c",
            desc: "C",
            updateTime: 30,
            access: 0,
            archived: false,
            origin: "user",
          },
        ],
        listWorkspaces: async () => [
          {
            id: "ws-1",
            title: "project-a",
            path: "/project/a",
            createdAt: 1_720_000_000_000,
            sessionIds: ["local-active", "local-disabled", "local-unbound"],
          },
        ],
        createSession: async () => "unused",
        setAccess: async () => undefined,
      },
      sendResponse,
    );

    await handler.handle({ from: "user-1", text: JSON.stringify({ action: SessionControlAction.LIST_SESSION }) });

    expect(sendResponse).toHaveBeenCalledOnce();
    expect(JSON.parse(sendResponse.mock.calls[0][0].text)).toEqual({
      action: "list_session_resp",
      ret: SessionControlRet.OK,
      errmsg: "",
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      model_info: null,
      sessions: [
        {
          sessionid: "mini-active",
          work_dir: "/project/a",
          desc: "A",
          update_time: 10,
          access: 1,
          blank: true,
          archived: false,
          origin: "user",
        },
      ],
      workspaces: [
        {
          id: "ws-1",
          title: "project-a",
          path: "/project/a",
          created_at: 1_720_000_000_000,
          session_ids: ["mini-active"],
        },
      ],
    });
  });

  it("creates a local session once when create_session is retried", async () => {
    const store = new SessionBindingStore("bot-1");
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const createSession = vi.fn(async () => {
      await createGate;
      return "local-created";
    });
    const responses: unknown[] = [];
    const handler = new SessionControlHandler(
      store,
      { listSession: async () => [], createSession, setAccess: async () => undefined },
      async (params) => {
        responses.push(JSON.parse(params.text));
      },
    );

    const request = JSON.stringify({
      action: SessionControlAction.CREATE_SESSION,
      sessionid: "mini-created",
      work_dir: "/project/new",
    });
    const first = handler.handle({ from: "user-1", text: request });
    const second = handler.handle({ from: "user-1", text: request });

    expect(createSession).toHaveBeenCalledOnce();
    releaseCreate();
    await Promise.all([first, second]);

    expect(responses).toHaveLength(2);
    expect(responses).toEqual([
      {
        action: "create_session_resp",
        ret: SessionControlRet.OK,
        errmsg: "",
        sessionid: "mini-created",
      },
      {
        action: "create_session_resp",
        ret: SessionControlRet.OK,
        errmsg: "",
        sessionid: "mini-created",
      },
    ]);
    expect(store.getSessionId("local-created")).toBe("mini-created");
  });

  it("sets access by protocol session id and returns the applied level", async () => {
    const store = new SessionBindingStore("bot-1");
    store.bind("local-1", "mini-1");
    const setAccess = vi.fn(async () => undefined);
    const responses: unknown[] = [];
    const handler = new SessionControlHandler(
      store,
      { listSession: async () => [], createSession: async () => "unused", setAccess },
      async (params) => {
        responses.push(JSON.parse(params.text));
      },
    );

    await handler.handle({
      from: "user-1",
      text: JSON.stringify({ action: SessionControlAction.SET_ACCESS, sessionid: "mini-1", access: 2 }),
    });

    expect(setAccess).toHaveBeenCalledOnce();
    expect(setAccess).toHaveBeenCalledWith("local-1", 2);
    expect(responses).toEqual([{
      action: "set_access_resp",
      ret: SessionControlRet.OK,
      errmsg: "",
      sessionid: "mini-1",
      access: 2,
    }]);
  });

  it("ignores malformed control requests without fabricating a response", async () => {
    const sendResponse = vi.fn(async () => undefined);
    const handler = new SessionControlHandler(
      new SessionBindingStore("bot-1"),
      { listSession: async () => [], createSession: async () => "unused", setAccess: async () => undefined },
      sendResponse,
    );

    const texts = ["not-json", JSON.stringify({}), JSON.stringify({ action: "" }), ""];
    for (const text of texts) {
      await handler.handle({ from: "user-1", text });
    }
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it.each([
    [false, "cmd1", "cmd1_resp"],
    [true, "cmd1", "cmd1_resp"],
    [true, "future_command", "future_command_resp"],
    [true, "tasknotify", "tasknotify_resp"],
  ] as const)("replies to unsupported actions with provider=%s, action=%s", async (hasProvider, action, responseAction) => {
    const callbacks = {
      listSession: vi.fn(async () => []), createSession: vi.fn(async () => "unused"), setAccess: vi.fn(async () => {}),
    };
    const send = vi.fn(async (_message: { to: string; text: string; contextToken?: string }) => {});
    const handler = new SessionControlHandler(new SessionBindingStore("bot-1"), hasProvider ? callbacks : undefined, send);
    expect(await handler.handle({ from: "user-1", contextToken: "request-context", text: JSON.stringify({ action }) })).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith({ to: "user-1", contextToken: "request-context", text: JSON.stringify({
      action: responseAction, ret: 1002, errmsg: "unknown_cmd",
    }) });
    expect(callbacks.listSession).not.toHaveBeenCalled();
    expect(callbacks.createSession).not.toHaveBeenCalled();
    expect(callbacks.setAccess).not.toHaveBeenCalled();
  });

  it("accepts legacy sync_heat without a provider, response or upload", async () => {
    const sendResponse = vi.fn(async () => undefined);
    const upload = vi.fn(async () => 0);
    const handler = new SessionControlHandler(new SessionBindingStore("bot-1"), undefined, sendResponse, upload);
    expect(await handler.handle({ from: "user-1", text: JSON.stringify({ action: "sync_heat", timestamp: -1 }) })).toBe(true);
    expect(await handler.handle({ from: "user-1", text: JSON.stringify({ action: "sync_heat" }) })).toBe(true);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(handler.pendingSyncTasks().size).toBe(0);
  });

  it("returns an error after a slow command fails", async () => {
    let rejectList!: (error: Error) => void;
    const listSession = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectList = reject; }));
    const sendResponse = vi.fn(async (_message: { text: string }) => undefined);
    const handler = new SessionControlHandler(
      new SessionBindingStore("bot-1"),
      { listSession, createSession: async () => "unused", setAccess: async () => undefined },
      sendResponse,
    );
    const handling = handler.handle({ from: "user-1", text: JSON.stringify({ action: "list_session" }) });
    expect(listSession).toHaveBeenCalledOnce();
    expect(sendResponse).not.toHaveBeenCalled();
    rejectList(new Error("list failed"));
    await handling;
    expect(JSON.parse(sendResponse.mock.calls[0][0].text)).toMatchObject({
      action: "list_session_resp", ret: SessionControlRet.INTERNAL_ERROR,
    });
  });

  it("returns an action-specific error for an incomplete create request", async () => {
    const sendResponse = vi.fn(async (params: { text: string }) => undefined);
    const handler = new SessionControlHandler(
      new SessionBindingStore("bot-1"),
      { listSession: async () => [], createSession: async () => "unused", setAccess: async () => undefined },
      sendResponse,
    );

    await handler.handle({
      from: "user-1",
      text: JSON.stringify({ action: SessionControlAction.CREATE_SESSION }),
    });

    expect(sendResponse).toHaveBeenCalledOnce();
    expect(JSON.parse(sendResponse.mock.calls[0][0].text)).toEqual({
      action: "create_session_resp",
      ret: SessionControlRet.INVALID_REQUEST,
      errmsg: "sessionid is required",
    });
  });

  describe("sync_msgs", () => {
    const history = (count: number, start = 0): ImportHistoryMessage[] =>
      Array.from({ length: count }, (_, index) => ({
        client_id: `dsh:${String(start + index)}`,
        message_type: index % 2 === 0 ? 1 : 2,
        create_time_ms: 1_000 + start + index,
        item_list: [{ type: 1, text_item: { text: `m${String(start + index)}` } }],
      }));

    const provider = (messages: ImportHistoryMessage[]): SessionProvider => ({
      listSession: async () => [],
      createSession: async () => "unused",
      setAccess: async () => undefined,
      listHistoryMessages: vi.fn(async () => messages),
    });

    const syncRequest = (sessionid?: string) => ({
      from: "user-1",
      text: JSON.stringify({ action: SessionControlAction.SYNC_MSGS, ...(sessionid ? { sessionid } : {}) }),
    });

    it("returns both asynchronous sync replies to the requesting member and group", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const send = vi.fn(async () => {});
      const handler = new SessionControlHandler(store, provider(history(1)), send, async () => 0);
      await handler.handle({ ...syncRequest("mini-1"), from: "member", groupId: "00042", contextToken: "once" });
      await handler.waitForSyncs();
      expect(send).toHaveBeenCalledTimes(2);
      for (const n of [1, 2]) {
        expect(send).toHaveBeenNthCalledWith(n, expect.objectContaining({
          to: "member", groupId: "00042", contextToken: "once",
        }));
      }
    });

    it("replies start then finish/success and uploads sorted batches", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const messages = history(HISTORY_UPLOAD_BATCH_SIZE + 5).reverse();
      const sessionProvider = provider(messages);
      const upload = vi.fn(async () => 0);
      const responses: unknown[] = [];
      const handler = new SessionControlHandler(store, sessionProvider, async (params) => {
        responses.push(JSON.parse(params.text));
      }, upload);

      await handler.handle(syncRequest("mini-1"));
      await handler.waitForSyncs();

      expect(sessionProvider.listHistoryMessages).toHaveBeenCalledWith("local-1");
      expect(upload).toHaveBeenCalledTimes(2);
      const batches = upload.mock.calls as unknown as [string, ImportHistoryMessage[]][];
      expect(batches[0][0]).toBe("mini-1");
      expect(batches[0][1]).toHaveLength(HISTORY_UPLOAD_BATCH_SIZE);
      expect(batches[0][1][0].create_time_ms).toBe(1_000);
      expect(batches[1][1]).toHaveLength(5);
      expect(responses).toEqual([
        { action: "sync_msgs_resp", ret: 0, errmsg: "", sessionid: "mini-1", status: "start" },
        { action: "sync_msgs_resp", ret: 0, errmsg: "", sessionid: "mini-1", status: "finish", result: "success" },
      ]);
    });

    it("treats an empty history as success without uploading", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const upload = vi.fn(async () => 0);
      const responses: Array<Record<string, unknown>> = [];
      const handler = new SessionControlHandler(store, provider([]), async (params) => {
        responses.push(JSON.parse(params.text));
      }, upload);

      await handler.handle(syncRequest("mini-1"));
      await handler.waitForSyncs();

      expect(upload).not.toHaveBeenCalled();
      expect(responses.map((response) => response.status)).toEqual(["start", "finish"]);
      expect(responses[1].result).toBe("success");
    });

    it("does not retry a failed batch and replies finish/fail", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const upload = vi.fn(async () => 1005);
      const responses: Array<Record<string, unknown>> = [];
      const handler = new SessionControlHandler(store, provider(history(3)), async (params) => {
        responses.push(JSON.parse(params.text));
      }, upload);

      await handler.handle(syncRequest("mini-1"));
      await handler.waitForSyncs();

      expect(upload).toHaveBeenCalledOnce();
      expect(responses[0].status).toBe("start");
      expect(responses[1]).toMatchObject({
        action: "sync_msgs_resp",
        ret: SessionControlRet.SYNC_FAILED,
        sessionid: "mini-1",
        status: "finish",
        result: "fail",
      });
    });

    it("stops at the first non-retryable batch failure", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const upload = vi.fn(async () => 1002);
      const responses: Array<Record<string, unknown>> = [];
      const handler = new SessionControlHandler(
        store,
        provider(history(HISTORY_UPLOAD_BATCH_SIZE * 2)),
        async (params) => {
          responses.push(JSON.parse(params.text));
        },
        upload,
      );

      await handler.handle(syncRequest("mini-1"));
      await handler.waitForSyncs();

      expect(upload).toHaveBeenCalledOnce();
      expect(responses[1]).toMatchObject({ result: "fail", ret: SessionControlRet.SYNC_FAILED });
    });

    it("reports provider read failures as finish/fail", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const sessionProvider: SessionProvider = {
        ...provider([]),
        listHistoryMessages: async () => {
          throw new Error("read failed");
        },
      };
      const responses: Array<Record<string, unknown>> = [];
      const handler = new SessionControlHandler(store, sessionProvider, async (params) => {
        responses.push(JSON.parse(params.text));
      }, async () => 0);

      await handler.handle(syncRequest("mini-1"));
      await handler.waitForSyncs();

      expect(responses.map((response) => response.status)).toEqual(["start", "finish"]);
      expect(responses[1]).toMatchObject({ result: "fail", ret: SessionControlRet.SYNC_FAILED });
    });

    it("rejects invalid requests with a single finish/fail and no start", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      const responses: Array<Record<string, unknown>> = [];
      const send = async (params: { text: string }) => {
        responses.push(JSON.parse(params.text));
      };

      await new SessionControlHandler(store, provider([]), send, async () => 0).handle(syncRequest());
      await new SessionControlHandler(store, provider([]), send, async () => 0).handle(syncRequest("cmd_session"));
      await new SessionControlHandler(store, provider([]), send, async () => 0).handle(syncRequest("unknown"));
      await new SessionControlHandler(store, provider([]), send).handle(syncRequest("mini-1"));

      expect(responses.map((response) => response.ret)).toEqual([
        SessionControlRet.INVALID_REQUEST,
        SessionControlRet.INVALID_REQUEST,
        SessionControlRet.INVALID_SESSION_ID,
        SessionControlRet.INTERNAL_ERROR,
      ]);
      expect(responses.every((response) => response.status === "finish" && response.result === "fail")).toBe(true);
    });

    it("returns before the upload finishes and rejects a concurrent sync of the same session", async () => {
      const store = new SessionBindingStore("bot-1");
      store.bind("local-1", "mini-1");
      let releaseUpload: () => void = () => undefined;
      const upload = vi.fn(() => new Promise<number>((resolve) => {
        releaseUpload = () => resolve(0);
      }));
      const responses: Array<Record<string, unknown>> = [];
      const handler = new SessionControlHandler(store, provider(history(1)), async (params) => {
        responses.push(JSON.parse(params.text));
      }, upload);

      // handle() resolves right after `start`, so the getUpdates loop is not blocked.
      await handler.handle(syncRequest("mini-1"));
      await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
      expect(responses).toEqual([expect.objectContaining({ status: "start" })]);

      await handler.handle(syncRequest("mini-1"));
      releaseUpload();
      await handler.waitForSyncs();

      expect(responses).toEqual([
        expect.objectContaining({ status: "start" }),
        expect.objectContaining({ status: "finish", result: "fail", ret: SessionControlRet.SYNC_IN_PROGRESS }),
        expect.objectContaining({ status: "finish", result: "success" }),
      ]);

      // The lock is released after finish, so a later sync starts again.
      await handler.handle(syncRequest("mini-1"));
      releaseUpload();
      await handler.waitForSyncs();
      expect(responses.slice(-2)).toEqual([
        expect.objectContaining({ status: "start" }),
        expect.objectContaining({ status: "finish", result: "success" }),
      ]);
    });

    it("splits batches by serialized size as well as message count", () => {
      const large = (id: number): ImportHistoryMessage => ({
        client_id: `dsh:${String(id)}`,
        message_type: 2,
        create_time_ms: id,
        item_list: [{ type: 1, text_item: { text: "x".repeat(HISTORY_UPLOAD_BATCH_BYTES / 3) } }],
      });
      const batches = splitHistoryBatches([large(1), large(2), large(3), large(4)]);
      expect(batches.map((batch) => batch.length)).toEqual([2, 2]);

      const oversized = { ...large(5), item_list: [{ type: 1, text_item: { text: "y".repeat(HISTORY_UPLOAD_BATCH_BYTES * 2) } }] };
      expect(splitHistoryBatches([large(1), oversized, large(6)]).map((batch) => batch.length)).toEqual([1, 1, 1]);

      expect(splitHistoryBatches(history(81)).map((batch) => batch.length))
        .toEqual([40, 40, 1]);
      expect(splitHistoryBatches([])).toEqual([]);
    });
  });
});
