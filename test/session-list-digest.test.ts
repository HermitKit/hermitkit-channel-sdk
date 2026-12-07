import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SessionBindingStore } from "../src/session/binding-store.js";
import { SessionControlHandler, SessionControlRet, type SessionInfo, type SessionProvider, type WorkspaceInfo } from "../src/session/control.js";
import { configureStateDir } from "../src/storage/state-dir.js";

describe("list_session digest", () => {
  let stateDir: string;
  let store: SessionBindingStore;
  let sessions: SessionInfo[];
  let workspaces: WorkspaceInfo[];
  let provider: SessionProvider;
  let handler: SessionControlHandler;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-list-digest-test-"));
    configureStateDir(stateDir);
    store = new SessionBindingStore("bot-1");
    store.bind("local-b", "mini-b");
    store.bind("local-a", "mini-a");
    sessions = [
      { localSessionId: "local-b", workDir: "/project/b", desc: "B", updateTime: 20, access: 2 },
      { localSessionId: "local-a", workDir: "/project/a", desc: "A", updateTime: 10, access: 1 },
    ];
    workspaces = [
      { id: "ws-b", title: "B", path: "/project/b", createdAt: 20, sessionIds: ["local-b", "local-a"] },
      { id: "ws-a", title: "A", path: "/project/a", createdAt: 10, sessionIds: ["local-a"] },
    ];
    provider = {
      listSession: async () => sessions,
      listWorkspaces: async () => workspaces,
      createSession: async () => "unused",
      setAccess: async () => undefined,
    };
    handler = new SessionControlHandler(store, provider, async () => undefined);
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    configureStateDir(undefined);
  });

  async function list(digest?: unknown, target = handler) {
    const responses: string[] = [];
    await target.handle(
      { from: "user-1", text: JSON.stringify({ action: "list_session", digest }) },
      async ({ text }) => { responses.push(text); },
    );
    expect(responses).toHaveLength(1);
    return JSON.parse(responses[0]);
  }

  it.each([undefined, "", "outdated", null, 123, {}, []].map((digest) => ({ digest })))(
    "returns the full payload for a missing or nonmatching digest ($digest)",
    async ({ digest }) => {
      const response = await list(digest);
      expect(response).toMatchObject({ action: "list_session_resp", ret: 0, errmsg: "" });
      expect(response.digest).toMatch(/^[a-f0-9]{64}$/);
      expect(response.sessions).toHaveLength(2);
      expect(response.workspaces).toHaveLength(2);
    },
  );

  it("returns only the digest for an unchanged payload and still supports later legacy requests", async () => {
    const first = await list();
    expect(await list(first.digest)).toEqual({
      action: "list_session_resp",
      ret: 0,
      errmsg: "",
      digest: first.digest,
      sessions: [],
      workspaces: [],
    });
    expect(await list()).toEqual(first);
  });

  it("keeps the digest across reordered provider data and handler recreation without sorting full responses", async () => {
    const first = await list();
    expect(first.sessions.map((session: { sessionid: string }) => session.sessionid)).toEqual(["mini-b", "mini-a"]);
    expect(first.workspaces[0].session_ids).toEqual(["mini-b", "mini-a"]);

    sessions.reverse();
    workspaces.reverse();
    workspaces[1].sessionIds.reverse();
    const recreated = new SessionControlHandler(new SessionBindingStore("bot-1"), provider, async () => undefined);
    expect(await list(first.digest, recreated)).toMatchObject({ digest: first.digest, sessions: [], workspaces: [] });
    const full = await list(undefined, recreated);
    expect(full.digest).toBe(first.digest);
    expect(full.sessions.map((session: { sessionid: string }) => session.sessionid)).toEqual(["mini-a", "mini-b"]);
    expect(full.workspaces.map((workspace: { id: string }) => workspace.id)).toEqual(["ws-a", "ws-b"]);
    expect(full.workspaces[1].session_ids).toEqual(["mini-a", "mini-b"]);
    expect(sessions.map((session) => session.localSessionId)).toEqual(["local-a", "local-b"]);
    expect(workspaces[1].sessionIds).toEqual(["local-a", "local-b"]);
  });

  it.each([
    ["session description", () => { sessions[0].desc = "新的会话标题"; }],
    ["session working directory", () => { sessions[0].workDir = "/project/renamed"; }],
    ["session update time", () => { sessions[0].updateTime += 1; }],
    ["session access", () => { sessions[0].access = 0; }],
    ["session blank state", () => { sessions[0].blank = false; }],
    ["session archived state", () => { sessions[0].archived = true; }],
    ["session origin", () => { sessions[0].origin = "agent"; }],
    ["workspace id", () => { workspaces[0].id = "ws-renamed"; }],
    ["workspace title", () => { workspaces[0].title = "新的项目标题"; }],
    ["workspace path", () => { workspaces[0].path = "/project/renamed"; }],
    ["workspace creation time", () => { workspaces[0].createdAt += 1; }],
    ["workspace session membership", () => { workspaces[0].sessionIds = ["local-b"]; }],
    ["removed session", () => { sessions.pop(); }],
    ["removed workspace", () => { workspaces.pop(); }],
    ["disabled session", () => { store.disable("local-b"); }],
    ["added session", () => {
      store.bind("local-c", "mini-c");
      sessions.push({ localSessionId: "local-c", workDir: "/project/c", desc: "C", updateTime: 30, access: 1 });
    }],
    ["added workspace", () => {
      workspaces.push({ id: "ws-c", title: "C", path: "/project/c", createdAt: 30, sessionIds: [] });
    }],
  ] as const)("returns a new digest and full lists after changing %s", async (_name, change) => {
    const first = await list();
    change();
    const changed = await list(first.digest);
    expect(changed.ret).toBe(0);
    expect(changed.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(changed.digest).not.toBe(first.digest);
    expect(changed.sessions.length).toBeGreaterThan(0);
    expect(changed.workspaces.length).toBeGreaterThan(0);
    expect(await list(changed.digest)).toMatchObject({ digest: changed.digest, sessions: [], workspaces: [] });
  });

  it("hashes normalized visible data instead of disabled sessions, unknown workspace references or default spelling", async () => {
    const first = await list();
    store.bind("local-hidden", "mini-hidden");
    store.disable("local-hidden");
    sessions.push(
      { localSessionId: "local-hidden", workDir: "/hidden", desc: "Hidden", updateTime: 99, access: 2 },
      { localSessionId: "local-unbound", workDir: "/unbound", desc: "Unbound", updateTime: 99, access: 2 },
    );
    workspaces[0].sessionIds.push("local-hidden", "local-unbound", "local-b");
    sessions[0].archived = false;
    sessions[0].origin = "user";
    expect(await list(first.digest)).toMatchObject({ digest: first.digest, sessions: [], workspaces: [] });
  });

  it("returns a new digest when all lists are cleared so clients can distinguish deletion from no change", async () => {
    const first = await list();
    sessions = [];
    workspaces = [];
    const cleared = await list(first.digest);
    expect(cleared).toMatchObject({ ret: 0, sessions: [], workspaces: [] });
    expect(cleared.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(cleared.digest).not.toBe(first.digest);
    const { model_info: _modelInfo, ...unchanged } = cleared;
    expect(await list(cleared.digest)).toEqual(unchanged);
    expect(await list()).toEqual(cleared);
  });

  it("supports providers without workspace metadata", async () => {
    provider.listWorkspaces = undefined;
    const first = await list();
    expect(first.sessions).toHaveLength(2);
    expect(first.workspaces).toEqual([]);
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await list(first.digest)).toMatchObject({ digest: first.digest, sessions: [], workspaces: [] });
  });

  it.each(["sessions", "workspaces", "provider"] as const)(
    "returns the existing error without a digest if %s is unavailable",
    async (failure) => {
      const first = await list();
      if (failure === "sessions") provider.listSession = async () => { throw new Error("sessions unavailable"); };
      if (failure === "workspaces") provider.listWorkspaces = async () => { throw new Error("workspaces unavailable"); };
      if (failure === "provider") handler = new SessionControlHandler(store, undefined, async () => undefined);
      const response = await list(first.digest);
      expect(response).toEqual({
        action: "list_session_resp",
        ret: SessionControlRet.INTERNAL_ERROR,
        errmsg: expect.any(String),
      });
    },
  );
});
