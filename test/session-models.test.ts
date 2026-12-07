import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionBindingStore } from "../src/session/binding-store.js";
import { SessionControlHandler, type AgentModelInfo, type SessionInfo, type SessionProvider } from "../src/session/control.js";
import { configureStateDir } from "../src/storage/state-dir.js";

describe("session model protocol", () => {
  let dir: string;
  let info: AgentModelInfo;
  let sessions: SessionInfo[];
  let provider: SessionProvider;
  let handler: SessionControlHandler;
  const create = vi.fn(async () => "created-local");
  const setModel = vi.fn(async (_id: string, options: { model: string; reasoningLevel?: string }) => {
    sessions[0]!.model = options.model;
    sessions[0]!.reasoningLevel = options.reasoningLevel ?? null;
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-models-"));
    configureStateDir(dir);
    const store = new SessionBindingStore("bot");
    store.bind("local", "mini");
    info = { defaultModel: "model-a", models: [
      { id: "model-a", name: "A", reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" },
      { id: "model-b", name: "B", reasoningLevels: [] },
    ] };
    sessions = [{ localSessionId: "local", workDir: "/work", desc: "A", updateTime: 1, access: 1,
      model: "model-a", reasoningLevel: "high" }];
    create.mockClear();
    setModel.mockClear();
    provider = { getModelInfo: async () => info, listSession: async () => sessions,
      createSession: create, setModel, setAccess: async () => undefined };
    handler = new SessionControlHandler(store, provider, async () => undefined);
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); configureStateDir(undefined); });

  async function command(request: object) {
    const responses: string[] = [];
    await handler.handle({ from: "user", text: JSON.stringify(request) }, async ({ text }) => { responses.push(text); });
    expect(responses).toHaveLength(1);
    return JSON.parse(responses[0]!);
  }
  const list = (digest?: string) => command({ action: "list_session", digest });
  const creating = (options: object = {}) => command({ action: "create_session", sessionid: "created-mini", work_dir: "/work/new", ...options });
  const setting = (options: object = {}) => command({ action: "set_model", sessionid: "mini", model: "model-a", ...options });

  it.each([{}, { reasoning_level: "low" }])("updates a bound session and invalidates the list digest for %j", async (wire) => {
    const before = await list();
    const options = { model: "model-a", ...("reasoning_level" in wire ? { reasoningLevel: wire.reasoning_level } : {}) };
    expect(await setting(wire)).toEqual({ action: "set_model_resp", ret: 0, errmsg: "", sessionid: "mini" });
    expect(setModel).toHaveBeenCalledWith("local", options);
    const after = await list(before.digest);
    expect(after.digest).not.toBe(before.digest);
    expect(after.sessions[0]).toMatchObject({ model: "model-a", update_time: 1 });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { sessionid: "" }, { sessionid: "cmd_session" }, { model: null }, { model: "" },
    { model: "missing" }, { reasoning_level: null }, { reasoning_level: "missing" },
    { model: "model-b", reasoning_level: "high" },
  ])("rejects an invalid model update %j without changing the session", async (wire) => {
    expect(await setting(wire)).toMatchObject({ action: "set_model_resp", ret: 1001 });
    expect(setModel).not.toHaveBeenCalled();
    expect(sessions[0]!.reasoningLevel).toBe("high");
  });

  it("rejects unknown bindings and plugins without the update callback", async () => {
    expect(await setting({ sessionid: "unknown" })).toMatchObject({ ret: 1003 });
    provider.setModel = undefined;
    expect(await setting()).toMatchObject({ ret: 1010 });
    expect(setModel).not.toHaveBeenCalled();
  });

  it.each(["catalog", "update"])("reports %s failures without a success response", async (failure) => {
    if (failure === "catalog") provider.getModelInfo = async () => { throw new Error("catalog unavailable"); };
    else provider.setModel = async () => { throw new Error("update unavailable"); };
    expect(await setting()).toMatchObject({ action: "set_model_resp", ret: 1011 });
    expect(sessions[0]!.reasoningLevel).toBe("high");
  });

  it("returns native model capabilities and per-session selections and omits capabilities for an unchanged digest", async () => {
    const full = await list();
    expect(full.model_info).toEqual({ default_model: "model-a", models: [
      { id: "model-a", name: "A", reasoning_levels: ["low", "high"], default_reasoning_level: "low" },
      { id: "model-b", name: "B", reasoning_levels: [] },
    ] });
    expect(full.sessions[0]).toMatchObject({ model: "model-a", reasoning_level: "high" });
    expect(await list(full.digest)).toEqual({ action: "list_session_resp", ret: 0, errmsg: "", digest: full.digest, sessions: [], workspaces: [] });
    sessions = [];
    expect((await list()).model_info).toEqual(full.model_info);
  });

  it("keeps the digest stable across catalog and level traversal order without mutating plugin data", async () => {
    const full = await list();
    info.models.reverse();
    info.models[1]!.reasoningLevels.reverse();
    const reordered = await list();
    expect(reordered.digest).toBe(full.digest);
    expect(reordered.model_info.models[0].id).toBe("model-b");
    expect(info.models[1]!.reasoningLevels).toEqual(["high", "low"]);
  });

  it.each(["model", "level", "name", "default model", "default level", "supported levels", "added", "removed", "cleared", "unsupported"])(
    "changes the digest when %s changes without a session timestamp change", async (change) => {
      const full = await list();
      switch (change) {
        case "model": sessions[0]!.model = "model-b"; break;
        case "level": sessions[0]!.reasoningLevel = "low"; break;
        case "name": info.models[0]!.name = "New name"; break;
        case "default model": info.defaultModel = "model-b"; break;
        case "default level": info.models[0]!.defaultReasoningLevel = "high"; break;
        case "supported levels": info.models[0]!.reasoningLevels.push("ultra"); break;
        case "added": info.models.push({ id: "model-c", name: "C", reasoningLevels: [] }); break;
        case "removed": info.models.pop(); break;
        case "cleared": info = { models: [] }; break;
        case "unsupported": provider.getModelInfo = undefined; break;
      }
      const changed = await list(full.digest);
      expect(changed.ret).toBe(0);
      expect(changed.digest).not.toBe(full.digest);
      expect(changed.sessions[0].update_time).toBe(1);
      expect(changed).toHaveProperty("model_info");
      expect(await list(changed.digest)).not.toHaveProperty("model_info");
    },
  );

  it.each(["duplicate model", "duplicate level", "invalid default model", "invalid default level", "missing levels", "query failed"])(
    "fails without a replacement snapshot when %s occurs", async (problem) => {
      switch (problem) {
        case "duplicate model": info.models.push(info.models[0]!); break;
        case "duplicate level": info.models[0]!.reasoningLevels.push("low"); break;
        case "invalid default model": info.defaultModel = "unknown"; break;
        case "invalid default level": info.models[0]!.defaultReasoningLevel = "unknown"; break;
        case "missing levels": delete (info.models[0] as Partial<typeof info.models[0]>).reasoningLevels; break;
        case "query failed": provider.getModelInfo = async () => { throw new Error("catalog failed"); }; break;
      }
      expect(await list()).toEqual({ action: "list_session_resp", ret: 1099, errmsg: expect.any(String) });
    },
  );

  it.each([
    [{}, undefined],
    [{ model: "model-a" }, { model: "model-a" }],
    [{ reasoning_level: "high" }, { reasoningLevel: "high" }],
    [{ model: "model-a", reasoning_level: "high" }, { model: "model-a", reasoningLevel: "high" }],
  ])("forwards create options %j and preserves omitted defaults", async (wire, options) => {
    expect(await creating(wire)).toEqual({ action: "create_session_resp", ret: 0, errmsg: "", sessionid: "created-mini" });
    expect(create.mock.calls).toEqual(options === undefined ? [["/work/new"]] : [["/work/new", options]]);
  });

  it.each([
    { model: "missing" }, { model: "model-b", reasoning_level: "high" },
    { model: "model-a", reasoning_level: "missing" }, { model: "" }, { model: null }, { model: 1 },
    { reasoning_level: " " }, { reasoning_level: null }, { reasoning_level: false },
  ])("rejects unsupported or malformed selection %j before creating", async (wire) => {
    expect(await creating(wire)).toMatchObject({ ret: 1001 });
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps legacy default creation but rejects explicit choices instead of letting old plugins ignore them", async () => {
    provider.getModelInfo = undefined;
    expect((await list()).model_info).toBeNull();
    expect(await creating({ model: "model-a" })).toMatchObject({ ret: 1010 });
    expect(create).not.toHaveBeenCalled();
    expect(await creating()).toMatchObject({ ret: 0 });
    expect(create.mock.calls).toEqual([["/work/new"]]);
  });

  it.each([false, true])("reuses the first creation after a slower concurrent catalog lookup (failed: %s)", async (failed) => {
    let release!: (value: AgentModelInfo) => void;
    let reject!: (error: Error) => void;
    const delayed = new Promise<AgentModelInfo>((resolve, fail) => { release = resolve; reject = fail; });
    provider.getModelInfo = vi.fn().mockResolvedValueOnce(info).mockReturnValueOnce(delayed);
    const first = creating({ model: "model-a", reasoning_level: "high" });
    const second = creating({ model: "model-b" });
    expect(await first).toMatchObject({ ret: 0 });
    if (failed) reject(new Error("catalog unavailable"));
    else release(info);
    expect(await second).toMatchObject({ ret: 0 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls).toEqual([["/work/new", { model: "model-a", reasoningLevel: "high" }]]);
    expect(await creating({ model: "missing" })).toMatchObject({ ret: 0 });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
