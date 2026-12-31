import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  monitor: vi.fn(),
  notifyStart: vi.fn(),
  notifyStop: vi.fn(),
  beat: vi.fn(),
  getLastBeat: vi.fn(),
  logout: vi.fn(),
  sendMessage: vi.fn(),
  importHistoryMsgs: vi.fn(),
  apiPostFetch: vi.fn(),
  apiGetFetch: vi.fn(),
}));

vi.mock("../src/monitor/monitor.js", () => ({
  monitorHermitKitProvider: mocks.monitor,
}));

vi.mock("../src/api/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/api.js")>();
  return {
    ...actual,
    notifyStart: mocks.notifyStart,
    notifyStop: mocks.notifyStop,
    beat: mocks.beat,
    getLastBeat: mocks.getLastBeat,
    logout: mocks.logout,
    importHistoryMsgs: mocks.importHistoryMsgs,
    apiPostFetch: mocks.apiPostFetch,
    apiGetFetch: mocks.apiGetFetch,
  };
});

vi.mock("../src/messaging/send.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/messaging/send.js")>();
  return { ...actual, sendMessageHermitKit: mocks.sendMessage };
});

import { createHermitKitClient } from "../src/client.js";
import { loadHermitKitAccount, saveHermitKitAccount } from "../src/auth/accounts.js";
import { CONTROL_SESSION_ID } from "../src/session/binding-store.js";
import * as qrLogin from "../src/auth/login-qr.js";

describe("HermitKitClient", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-client-test-"));
    mocks.notifyStart.mockResolvedValue({ ret: 0 });
    mocks.notifyStop.mockResolvedValue({ ret: 0 });
    mocks.beat.mockResolvedValue(0);
    mocks.getLastBeat.mockResolvedValue(undefined);
    mocks.logout.mockResolvedValue(0);
    mocks.sendMessage.mockResolvedValue({ messageId: "cid-1" });
    mocks.importHistoryMsgs.mockResolvedValue(0);
    mocks.monitor.mockImplementation(async (opts: { abortSignal?: AbortSignal }) => {
      await new Promise<void>((resolve) => {
        opts.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
    });
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("starts monitoring in the background and stops cleanly", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
    });

    await client.start();

    expect(client.running).toBe(true);
    expect(mocks.notifyStart).toHaveBeenCalledOnce();
    expect(mocks.monitor).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "bot-1" }),
    );

    await client.stop();
    expect(client.running).toBe(false);
    expect(mocks.notifyStop).toHaveBeenCalledOnce();
    expect(mocks.logout).not.toHaveBeenCalled();
  });

  it("logs out through AppSvr before stopping, retaining credentials and session mappings", async () => {
    const client = createHermitKitClient({
      token: "bot-token", accountId: "bot-logout", stateDir,
      baseUrl: "https://message.test", appBaseUrl: "https://app.test",
    });
    saveHermitKitAccount(client.accountId, { token: "bot-token", userId: "user" });
    const sessionId = await client.enableSessionId("local");
    let finish!: (code: number) => void;
    mocks.logout.mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; }));
    await client.start();
    const pending = client.logout();
    expect(mocks.logout).toHaveBeenCalledExactlyOnceWith({ baseUrl: "https://app.test", token: "bot-token", body: { userid: "user" } });
    expect(client.running).toBe(true);
    expect(mocks.notifyStop).not.toHaveBeenCalled();
    finish(0);
    await pending;
    expect(client.running).toBe(false);
    expect(mocks.notifyStop).toHaveBeenCalledOnce();
    expect(loadHermitKitAccount(client.accountId)?.token).toBe("bot-token");
    expect(client.getSessionId("local")).toBe(sessionId);
  });

  it("keeps the client running when AppSvr rejects logout", async () => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", stateDir });
    await client.start();
    try {
      mocks.logout.mockResolvedValueOnce(1001);
      await expect(client.logout("user")).rejects.toThrow("logout failed: errcode=1001");
      expect(client.running).toBe(true);
      expect(mocks.notifyStop).not.toHaveBeenCalled();
    } finally { await client.stop(); }
  });

  it("keeps the client running on logout transport failure without retrying", async () => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", stateDir });
    await client.start();
    try {
      mocks.logout.mockRejectedValueOnce(new Error("network unavailable"));
      await expect(client.logout("user")).rejects.toThrow("network unavailable");
      expect(mocks.logout).toHaveBeenCalledOnce();
      expect(client.running).toBe(true);
      expect(mocks.notifyStop).not.toHaveBeenCalled();
    } finally { await client.stop(); }
  });

  it("rejects logout without a bot token before making a request", async () => {
    const client = createHermitKitClient({ stateDir });
    await expect(client.logout()).rejects.toThrow("not configured");
    expect(mocks.logout).not.toHaveBeenCalled();
  });

  it("uses the plugin's explicit bound userid when logging out", async () => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", userId: "configured-user", stateDir });
    saveHermitKitAccount(client.accountId, { token: "bot-token", userId: "cached-user" });
    await client.logout("bound-user");
    expect(mocks.logout).toHaveBeenCalledExactlyOnceWith({
      baseUrl: client.appBaseUrl, token: "bot-token", body: { userid: "bound-user" },
    });
  });

  it.each([undefined, "cached-user"])("uses the configured owner for heartbeats and logout with cached user %s", async cachedUser => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", userId: " bound-user ", stateDir });
    if (cachedUser) saveHermitKitAccount(client.accountId, { userId: cachedUser });
    try {
      await client.start();
      expect(mocks.getLastBeat).toHaveBeenCalledWith(expect.objectContaining({ body: { id: "bound-user" } }));
      await client.logout();
      expect(mocks.logout).toHaveBeenCalledExactlyOnceWith({
        baseUrl: client.appBaseUrl, token: "bot-token", body: { userid: "bound-user" },
      });
      expect(client.running).toBe(false);
    } finally { await client.stop(); }
  });

  it("rejects an explicitly empty logout userid without falling back to another owner", async () => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", userId: "configured-user", stateDir });
    saveHermitKitAccount(client.accountId, { userId: "cached-user" });
    await expect(client.logout(" ")).rejects.toThrow("userid is required");
    expect(mocks.logout).not.toHaveBeenCalled();
  });

  it("preserves an active client when no bound userid is available", async () => {
    const client = createHermitKitClient({ token: "bot-token", accountId: "bot-logout", stateDir });
    await client.start();
    try {
      await expect(client.logout()).rejects.toThrow("userid is required");
      expect(mocks.logout).not.toHaveBeenCalled();
      expect(client.running).toBe(true);
      expect(mocks.notifyStop).not.toHaveBeenCalled();
    } finally { await client.stop(); }
  });

  it("passes the agent source through the client QR login entry point", async () => {
    mocks.apiPostFetch.mockResolvedValueOnce(JSON.stringify({
      qrcode: "qr-token", qrcode_img_content: "https://example.invalid/bind?qrcode=qr-token",
    }));
    const client = createHermitKitClient({ stateDir });
    const qr = await client.loginWithQrStart({ force: true, multisession: true, source: "codex" });
    expect(qr.qrcodeUrl).toBe("https://example.invalid/bind?qrcode=qr-token&multisession=1&source=codex");
  });

  it("includes source in the terminal login QR and completes login", async () => {
    mocks.apiPostFetch.mockResolvedValueOnce(JSON.stringify({
      qrcode: "qr-token", qrcode_img_content: "https://example.invalid/bind?qrcode=qr-token",
    }));
    mocks.apiGetFetch.mockResolvedValueOnce(JSON.stringify({
      status: "confirmed", bot_token: "fixture-token", ilink_bot_id: "fixture-bot", ilink_user_id: "fixture-user",
      baseurl: "https://weclaw.weixin.qq.com",
    }));
    const display = vi.spyOn(qrLogin, "displayQRCode").mockResolvedValue(undefined);
    try {
      const client = createHermitKitClient({ stateDir });
      await client.login({ source: "dsh" });
      expect(display).toHaveBeenCalledExactlyOnceWith("https://example.invalid/bind?qrcode=qr-token&multisession=1&source=dsh");
      expect(client.configured).toBe(true);
      expect(client.baseUrl).toBe("https://hermitkit.weixin.qq.com");
      expect(loadHermitKitAccount(client.accountId)?.baseUrl).toBe("https://hermitkit.weixin.qq.com");
    } finally {
      display.mockRestore();
    }
  });

  it("sends text through the stable facade", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      filterMarkdown: false,
    });

    const result = await client.sendText("user-1", "hello", {
      contextToken: "ctx-1",
      sessionId: "session-1",
      clientId: "client-1",
    });

    expect(result).toEqual({ messageId: "cid-1" });
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "user-1",
        text: "hello",
        clientId: "client-1",
        sessionId: "session-1",
        opts: expect.objectContaining({ token: "token-1", contextToken: "ctx-1" }),
      }),
    );
  });

  it("does not start an old monitor if stopped while the startup notification is pending", async () => {
    let finishStart!: (value: { ret: number }) => void;
    mocks.notifyStart.mockImplementationOnce(() => new Promise((resolve) => { finishStart = resolve; }));
    const client = createHermitKitClient({ token: "token-1", accountId: "bot-1", stateDir });
    const starting = client.start();
    await client.stop();
    finishStart({ ret: 0 });
    await expect(starting).resolves.toBeUndefined();
    expect(mocks.notifyStart.mock.calls[0][0].abortSignal.aborted).toBe(true);
    expect(mocks.monitor).not.toHaveBeenCalled();
    expect(client.running).toBe(false);
  });

  it("uploads history through the AppSvr gateway while other APIs keep baseUrl", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      baseUrl: "https://channel.example.test",
      filterMarkdown: false,
    });
    expect(client.appBaseUrl).toBe("https://hermitkit.weixin.qq.com");

    await client.importHistoryMsgs("session-1", []);
    await client.sendText("user-1", "hello", { contextToken: "ctx-1" });

    expect(mocks.importHistoryMsgs).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://hermitkit.weixin.qq.com", token: "token-1" }),
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ opts: expect.objectContaining({ baseUrl: "https://channel.example.test" }) }),
    );

    const custom = createHermitKitClient({ token: "token-1", accountId: "bot-1", stateDir, appBaseUrl: "http://101.91.34.177" });
    await custom.importHistoryMsgs("session-1", []);
    expect(mocks.importHistoryMsgs).toHaveBeenLastCalledWith(expect.objectContaining({ baseUrl: "http://101.91.34.177" }));
  });

  it.each(["weclaw", "ae"])("uses the new gateway for saved and configured %s addresses", async (host) => {
    createHermitKitClient({ stateDir });
    const oldBaseUrl = `https://${host}.weixin.qq.com`;
    saveHermitKitAccount("legacy-bot", { token: "token-1", baseUrl: oldBaseUrl });

    const clients = [
      createHermitKitClient({ accountId: "legacy-bot", stateDir }),
      createHermitKitClient({ accountId: "legacy-bot", stateDir, baseUrl: oldBaseUrl, appBaseUrl: oldBaseUrl }),
    ];
    for (const client of clients) {
      expect(client.baseUrl).toBe("https://hermitkit.weixin.qq.com");
      expect(client.account.baseUrl).toBe("https://hermitkit.weixin.qq.com");
      expect(client.appBaseUrl).toBe("https://hermitkit.weixin.qq.com");
      expect(client.cdnBaseUrl).toBe("https://novac2c.cdn.weixin.qq.com/c2c");
      await client.sendText("user-1", "hello", { contextToken: "ctx-1" });
      expect(mocks.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        opts: expect.objectContaining({ baseUrl: "https://hermitkit.weixin.qq.com" }),
      }));
    }
  });

  it("feeds a control command through the handler and captures its outbound response", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      sessionProvider: {
        getModelInfo: async () => ({ defaultModel: "model-a", models: [
          { id: "model-a", name: "Model A", reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" },
        ] }),
        listSession: async () => [
          { localSessionId: "local-1", workDir: "/project", desc: "Project", updateTime: 1, access: 1, model: "model-a", reasoningLevel: "high" },
        ],
        createSession: async () => "unused",
        setAccess: async () => undefined,
      },
    });
    await client.enableSessionId("local-1");

    const result = await client.debugControlMessage({
      from: "debug-user",
      text: JSON.stringify({ action: "list_session" }),
      contextToken: "ctx-debug",
    });

    expect(result.handled).toBe(true);
    expect(result.outbound).toHaveLength(1);
    expect(result.outbound[0]).toEqual(expect.objectContaining({
      to: "debug-user",
      sessionId: CONTROL_SESSION_ID,
      contextToken: "ctx-debug",
    }));
    expect(JSON.parse(result.outbound[0].text)).toEqual({
      action: "list_session_resp",
      ret: 0,
      errmsg: "",
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      model_info: { default_model: "model-a", models: [
        { id: "model-a", name: "Model A", reasoning_levels: ["low", "high"], default_reasoning_level: "low" },
      ] },
      sessions: [
        {
          sessionid: expect.any(String),
          work_dir: "/project",
          desc: "Project",
          update_time: 1,
          access: 1,
          archived: false,
          origin: "user",
          model: "model-a",
          reasoning_level: "high",
        },
      ],
      workspaces: [],
    });

    const digest = JSON.parse(result.outbound[0].text).digest;
    const unchanged = await client.debugControlMessage({
      from: "debug-user",
      text: JSON.stringify({ action: "list_session", digest }),
      contextToken: "ctx-debug",
    });
    expect(unchanged.handled).toBe(true);
    expect(unchanged.outbound).toHaveLength(1);
    expect(unchanged.outbound[0]).toEqual(expect.objectContaining({
      to: "debug-user",
      sessionId: CONTROL_SESSION_ID,
      contextToken: "ctx-debug",
    }));
    expect(JSON.parse(unchanged.outbound[0].text)).toEqual({
      action: "list_session_resp",
      ret: 0,
      errmsg: "",
      digest,
      sessions: [],
      workspaces: [],
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("captures both sync_msgs start and finish when waiting for background work", async () => {
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => { releaseUpload = resolve; });
    mocks.importHistoryMsgs.mockImplementation(async () => {
      await uploadGate;
      return 0;
    });
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      sessionProvider: {
        listSession: async () => [],
        createSession: async () => "unused",
        setAccess: async () => undefined,
        listHistoryMessages: async () => [
          { client_id: "dsh:u1", message_type: 1, create_time_ms: 1, item_list: [] },
        ],
      },
    });
    const sessionId = await client.enableSessionId("local-1");
    const text = JSON.stringify({ action: "sync_msgs", sessionid: sessionId });

    // Without waiting only `start` is captured; the upload is still blocked.
    const quick = await client.debugControlMessage({ from: "debug-user", text });
    expect(quick.outbound.map((message) => JSON.parse(message.text).status)).toEqual(["start"]);
    releaseUpload();
    // stop() drains background syncs, so the per-session lock is released afterwards.
    await client.stop();

    const full = await client.debugControlMessage({ from: "debug-user", text, waitForBackground: true });
    expect(full.outbound.map((message) => JSON.parse(message.text))).toEqual([
      expect.objectContaining({ action: "sync_msgs_resp", sessionid: sessionId, status: "start" }),
      expect.objectContaining({ action: "sync_msgs_resp", sessionid: sessionId, status: "finish", result: "success" }),
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("rejects operations until configured", async () => {
    const client = createHermitKitClient({ accountId: "missing", stateDir });
    await expect(client.sendText("user-1", "hello")).rejects.toThrow("not configured");
  });

  it.each([JSON.stringify({ action: "sync_heat" }), "not-json", ""])("does not derive a heartbeat from cmd_session %j", async (text) => {
    const client = createHermitKitClient({ token: "token-1", accountId: "bot-1", stateDir });
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_792_000_000_000);
    try {
      expect(client.lastSyncHeartbeatAt).toBeUndefined();
      mocks.monitor.mockImplementationOnce(async (opts: any) => {
        await opts.onMessage({
          from_user_id: "user-1", session_id: CONTROL_SESSION_ID, create_time_ms: 1,
          item_list: [{ type: 1, text_item: { text } }],
        }, {});
      });
      const onMessage = vi.fn();
      await client.start({ onMessage });
      await client.waitUntilStopped();
      expect(client.lastSyncHeartbeatAt).toBeUndefined();
      expect(onMessage).not.toHaveBeenCalled();
      expect(mocks.sendMessage).not.toHaveBeenCalled();
      expect(mocks.importHistoryMsgs).not.toHaveBeenCalled();
      const fresh = createHermitKitClient({ token: "token-2", accountId: "bot-2", stateDir });
      expect(fresh.lastSyncHeartbeatAt).toBeUndefined();
    } finally {
      await client.stop();
      clock.mockRestore();
    }
  });

  it("handles cmd_session control messages without invoking the agent callback", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      sessionProvider: {
        listSession: async () => [
          { localSessionId: "local-1", workDir: "/project", desc: "Project", updateTime: 1, access: 1 },
        ],
        createSession: async () => "unused",
        setAccess: async () => undefined,
      },
      downloadInboundMedia: false,
    });
    await client.enableSessionId("local-1");

    mocks.monitor.mockImplementationOnce(async (opts: any) => {
      await opts.onMessage(
        {
          from_user_id: "user-1",
          session_id: CONTROL_SESSION_ID,
          context_token: "ctx-control", group_id: "group-control",
          item_list: [{ type: 1, text_item: { text: JSON.stringify({ action: "list_session" }) } }],
        },
        {
          baseUrl: "https://example.invalid",
          cdnBaseUrl: "https://cdn.example.invalid",
          token: "token-1",
          accountId: "bot-1",
          typingTicket: "ticket",
        },
      );
    });

    const onMessage = vi.fn();
    await client.start({ onMessage });
    await client.waitUntilStopped();

    expect(client.lastSyncHeartbeatAt).toBeUndefined();
    expect(onMessage).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "user-1",
        sessionId: CONTROL_SESSION_ID,
        opts: expect.objectContaining({ contextToken: "ctx-control", groupId: "group-control" }),
      }),
    );
    const response = JSON.parse(mocks.sendMessage.mock.calls[0][0].text);
    expect(response.sessions).toEqual([
      {
        sessionid: expect.any(String),
        work_dir: "/project",
        desc: "Project",
        update_time: 1,
        access: 1,
        archived: false,
        origin: "user",
      },
    ]);
    expect(response.workspaces).toEqual([]);

    await client.stop();
  });

  it("uses the unknown command's response action and preserves routing without forwarding to the agent", async () => {
    const client = createHermitKitClient({ token: "token-1", accountId: "bot-1", stateDir });
    mocks.monitor.mockImplementationOnce(async (opts: any) => {
      await opts.onMessage({ from_user_id: "user-1", session_id: CONTROL_SESSION_ID, context_token: "unknown-context",
        item_list: [{ type: 1, text_item: { text: JSON.stringify({ action: "cmd1" }) } }],
      }, {});
    });
    const onMessage = vi.fn();
    try {
      await client.start({ onMessage });
      await client.waitUntilStopped();
      expect(onMessage).not.toHaveBeenCalled();
      expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        to: "user-1", sessionId: CONTROL_SESSION_ID, opts: expect.objectContaining({ contextToken: "unknown-context" }),
        text: JSON.stringify({ action: "cmd1_resp", ret: 1002, errmsg: "unknown_cmd" }),
      }));
      expect(client.lastSyncHeartbeatAt).toBeUndefined();
      expect(mocks.importHistoryMsgs).not.toHaveBeenCalled();
    } finally { await client.stop(); }
  });

  it("never restores, persists or reuses a reply token across messages or clients", async () => {
    const options = { token: "fixture", accountId: "bot-context", stateDir };
    const dir = path.join(stateDir, "hermitkit", "accounts");
    fs.mkdirSync(dir, { recursive: true });
    const legacy = path.join(dir, "bot-context.context-tokens.json");
    const old = JSON.stringify({ sender: "stale" });
    fs.writeFileSync(legacy, old);
    const client = createHermitKitClient(options);
    await client.sendText("sender", "before");
    mocks.monitor.mockImplementationOnce(async (opts: any) => {
      await opts.onMessage({ from_user_id: "sender", group_id: "g1", context_token: "current" }, {});
      await opts.onMessage({ from_user_id: "sender", group_id: "g2" }, {});
    });
    await client.start({ onMessage: async ({ from, groupId, contextToken }) => {
      await client.sendText(from, "reply", { groupId, contextToken });
    } });
    await client.waitUntilStopped();
    await client.stop();
    await createHermitKitClient(options).sendText("sender", "after");
    expect(mocks.sendMessage.mock.calls.map(([{ opts }]) => [opts.groupId, opts.contextToken])).toEqual([
      [undefined, undefined], ["g1", "current"], ["g2", undefined], [undefined, undefined],
    ]);
    expect(fs.readFileSync(legacy, "utf8")).toBe(old);
  });

  it("routes an inbound protocol session to its local session", async () => {
    const client = createHermitKitClient({
      token: "token-1",
      accountId: "bot-1",
      stateDir,
      downloadInboundMedia: false,
    });
    const sessionId = await client.enableSessionId("local-1");

    mocks.monitor.mockImplementationOnce(async (opts: any) => {
      await opts.onMessage(
        {
          from_user_id: "user-1",
          session_id: sessionId,
          context_token: "ctx-1", group_id: "group-1",
          item_list: [{ type: 1, text_item: { text: "hello" } }],
        },
        {
          baseUrl: "https://example.invalid",
          cdnBaseUrl: "https://cdn.example.invalid",
          token: "token-1",
          accountId: "bot-1",
        },
      );
    });

    const onMessage = vi.fn();
    await client.start({ onMessage });
    await client.waitUntilStopped();

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "user-1",
        sessionId,
        localSessionId: "local-1",
        groupId: "group-1", contextToken: "ctx-1",
        text: "hello",
      }),
    );
    expect(client.lastSyncHeartbeatAt).toBeUndefined();
    await client.stop();
  });
});
