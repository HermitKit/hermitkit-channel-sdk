import { createHash } from "node:crypto";

import { CONTROL_SESSION_ID, SessionBindingConflictError, SessionBindingStore } from "./binding-store.js";
import type { ImportHistoryMessage } from "../api/types.js";
import { logger } from "../util/logger.js";

export { CONTROL_SESSION_ID } from "./binding-store.js";

export interface SessionInfo {
  localSessionId: string;
  workDir: string;
  desc: string;
  updateTime: number;
  access: SessionAccess;
  /** Agent's authoritative blank state. Omitted when unavailable. */
  blank?: boolean;
  /** Whether the backing agent session is archived. Defaults to false. */
  archived?: boolean;
  /** Agent session origin, for example "user". Defaults to "user". */
  origin?: string;
  /** Current agent-owned model selection; null means unavailable. */
  model?: string | null;
  reasoningLevel?: string | null;
}

export interface ModelInfo {
  id: string;
  name: string;
  reasoningLevels: string[];
  defaultReasoningLevel?: string;
}

export interface AgentModelInfo {
  models: ModelInfo[];
  defaultModel?: string;
}

export interface CreateSessionOptions {
  model?: string;
  reasoningLevel?: string;
}

export interface SetModelOptions {
  model: string;
  reasoningLevel?: string;
}

/** Workspace metadata supplied by the plugin. sessionIds contain local session ids. */
export interface WorkspaceInfo {
  id: string;
  title: string;
  path: string;
  createdAt: number;
  sessionIds: string[];
}

/** Permission level exposed to the mini program for one agent session. */
export const SessionAccess = {
  READ_ONLY: 0,
  WORKSPACE_WRITE: 1,
  FULL_ACCESS: 2,
} as const;

export type SessionAccess = typeof SessionAccess[keyof typeof SessionAccess];

/** Plugin/agent-owned operations used by the SDK session control channel. */
export interface SessionProvider {
  /** Implement together with support for createSession's model options. */
  getModelInfo?(): Promise<AgentModelInfo>;
  listSession(): Promise<SessionInfo[]>;
  /** Optional workspace metadata used by the list_session response. */
  listWorkspaces?(): Promise<WorkspaceInfo[]>;
  createSession(workDir: string, options?: CreateSessionOptions): Promise<string>;
  /** Update this session's selection for subsequent model requests. */
  setModel?(localSessionId: string, options: SetModelOptions): Promise<void>;
  /** Apply an access level to a plugin-owned local session id. */
  setAccess(localSessionId: string, access: SessionAccess): Promise<void>;
  /**
   * Optional: read the local history of one session for sync_msgs.
   * Messages must carry stable client_ids; order does not matter.
   */
  listHistoryMessages?(localSessionId: string): Promise<ImportHistoryMessage[]>;
}

/**
 * Uploads one batch of history for a protocol session and returns the AppSvr
 * errcode (0 = ok). Supplied by the client; injectable for tests.
 */
export type HistoryUploader = (sessionId: string, messages: ImportHistoryMessage[]) => Promise<number>;

export const SessionControlAction = {
  LIST_SESSION: "list_session",
  LIST_SESSION_RESP: "list_session_resp",
  CREATE_SESSION: "create_session",
  CREATE_SESSION_RESP: "create_session_resp",
  SET_ACCESS: "set_access",
  SET_ACCESS_RESP: "set_access_resp",
  SET_MODEL: "set_model",
  SET_MODEL_RESP: "set_model_resp",
  SYNC_MSGS: "sync_msgs",
  SYNC_MSGS_RESP: "sync_msgs_resp",
  SYNC_HEAT: "sync_heat",
} as const;

export const SessionControlRet = {
  OK: 0,
  INVALID_REQUEST: 1001,
  UNKNOWN_ACTION: 1002,
  INVALID_SESSION_ID: 1003,
  INVALID_WORK_DIR: 1004,
  CREATE_FAILED: 1005,
  INVALID_ACCESS: 1006,
  SET_ACCESS_FAILED: 1007,
  SYNC_IN_PROGRESS: 1008,
  SYNC_FAILED: 1009,
  UNSUPPORTED_OPERATION: 1010,
  SET_MODEL_FAILED: 1011,
  INTERNAL_ERROR: 1099,
} as const;

export const SyncMsgsStatus = {
  START: "start",
  FINISH: "finish",
} as const;

export const SyncMsgsResult = {
  SUCCESS: "success",
  FAIL: "fail",
} as const;

/** Maximum messages per history upload batch. */
export const HISTORY_UPLOAD_BATCH_SIZE = 40;
/**
 * Serialized size budget per upload call. Agent replies with many tool calls
 * can be tens of KiB each, so a count-only batch may exceed the CGI body limit.
 */
export const HISTORY_UPLOAD_BATCH_BYTES = 512 * 1024;

type SessionControlRequest = Record<string, unknown> & { action: string };

type ModelInfoResponse = {
  models: Array<{
    id: string;
    name: string;
    reasoning_levels: string[];
    default_reasoning_level?: string;
  }>;
  default_model?: string;
};

type SessionControlResponse = {
  action: string;
  ret: number;
  errmsg: string;
  digest?: string;
  model_info?: ModelInfoResponse | null;
  sessions?: Array<{
    sessionid: string;
    work_dir: string;
    desc: string;
    update_time: number;
    access: SessionAccess;
    archived: boolean;
    origin: string;
    blank?: boolean;
    model?: string | null;
    reasoning_level?: string | null;
  }>;
  workspaces?: Array<{
    id: string;
    title: string;
    path: string;
    created_at: number;
    session_ids: string[];
  }>;
  sessionid?: string;
  access?: SessionAccess;
  status?: string;
  result?: string;
};

export interface SessionControlMessage {
  readonly from: string;
  readonly text: string;
  readonly contextToken?: string;
  readonly groupId?: string;
}

export interface SessionControlResponseMessage {
  readonly to: string;
  readonly text: string;
  readonly contextToken?: string;
  readonly groupId?: string;
}

type SendResponse = (params: SessionControlResponseMessage) => Promise<void>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequest(text: string): SessionControlRequest | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || typeof parsed.action !== "string" || !parsed.action.trim()) return undefined;
    return parsed as SessionControlRequest;
  } catch {
    return undefined;
  }
}

function errorResponse(action: string, ret: number, errmsg: string): SessionControlResponse {
  return { action, ret, errmsg };
}

function successResponse(action: string, extra: Partial<SessionControlResponse> = {}): SessionControlResponse {
  return { action, ret: SessionControlRet.OK, errmsg: "", ...extra };
}

function normalizeSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sessionId = value.trim();
  return sessionId || undefined;
}

function normalizeWorkDir(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const workDir = value.trim();
  return workDir || undefined;
}

function normalizeAccess(value: unknown): SessionAccess | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value === SessionAccess.READ_ONLY) return SessionAccess.READ_ONLY;
  if (value === SessionAccess.WORKSPACE_WRITE) return SessionAccess.WORKSPACE_WRITE;
  if (value === SessionAccess.FULL_ACCESS) return SessionAccess.FULL_ACCESS;
  return undefined;
}

function validModelId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/** Validate plugin data and construct protocol objects in a fixed field order. */
function modelInfoResponse(value: AgentModelInfo): ModelInfoResponse {
  if (!isRecord(value) || !Array.isArray(value.models)) throw new Error("invalid model info");
  const ids = new Set<string>();
  const models = value.models.map((model) => {
    if (!isRecord(model) || !validModelId(model.id) || ids.has(model.id)
      || typeof model.name !== "string" || !model.name.trim() || !Array.isArray(model.reasoningLevels)
      || !model.reasoningLevels.every(validModelId)
      || new Set(model.reasoningLevels).size !== model.reasoningLevels.length) {
      throw new Error("invalid or duplicate model/ reasoning level");
    }
    ids.add(model.id);
    if (model.defaultReasoningLevel !== undefined && !model.reasoningLevels.includes(model.defaultReasoningLevel)) {
      throw new Error(`invalid default reasoning level for model ${model.id}`);
    }
    return {
      id: model.id,
      name: model.name,
      reasoning_levels: [...model.reasoningLevels],
      ...(model.defaultReasoningLevel === undefined ? {} : { default_reasoning_level: model.defaultReasoningLevel }),
    };
  });
  if (value.defaultModel !== undefined && !ids.has(value.defaultModel)) throw new Error("invalid default model");
  return { models, ...(value.defaultModel === undefined ? {} : { default_model: value.defaultModel }) };
}

function sessionSelection(value: unknown, field: string): string | null {
  if (value === null || validModelId(value)) return value;
  throw new Error(`invalid session ${field}`);
}

/** Hash the visible payload without changing the response's list order. */
function sessionListDigest(
  sessions: NonNullable<SessionControlResponse["sessions"]>,
  workspaces: NonNullable<SessionControlResponse["workspaces"]>,
  modelInfo: ModelInfoResponse | null,
): string {
  const normalized = {
    sessions: [...sessions].sort((a, b) => a.sessionid < b.sessionid ? -1 : a.sessionid > b.sessionid ? 1 : 0),
    workspaces: workspaces
      .map((workspace) => ({ ...workspace, session_ids: [...workspace.session_ids].sort() }))
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    model_info: modelInfo === null ? null : {
      models: modelInfo.models
        .map((model) => ({ ...model, reasoning_levels: [...model.reasoning_levels].sort() }))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      ...(modelInfo.default_model === undefined ? {} : { default_model: modelInfo.default_model }),
    },
  };
  return createHash("sha256").update(JSON.stringify(normalized), "utf8").digest("hex");
}

/** Handles JSON commands carried on the reserved cmd_session channel. */
export class SessionControlHandler {
  private readonly pendingCreates = new Map<string, Promise<string>>();
  private readonly activeSyncs = new Set<string>();
  /** In-flight background history uploads, exposed for shutdown and tests. */
  private readonly syncTasks = new Set<Promise<void>>();

  constructor(
    private readonly bindings: SessionBindingStore,
    private readonly provider: SessionProvider | undefined,
    private readonly sendResponse: SendResponse,
    private readonly uploadHistory?: HistoryUploader,
  ) {}

  /** Resolve once every background sync started so far has replied `finish`. */
  async waitForSyncs(): Promise<void> {
    await Promise.allSettled([...this.syncTasks]);
  }

  /** Snapshot of in-flight background syncs, so a caller can await only the ones it started. */
  pendingSyncTasks(): ReadonlySet<Promise<void>> {
    return new Set(this.syncTasks);
  }

  async handle(message: SessionControlMessage, sendResponse: SendResponse = this.sendResponse): Promise<boolean> {
    const request = parseRequest(message.text);
    if (!request) {
      logger.warn(
        `SessionControlHandler: invalid control request from=${message.from} textLen=${message.text.length}`,
      );
      return true;
    }

    switch (request.action) {
      case SessionControlAction.SYNC_HEAT:
        return true;
      case SessionControlAction.LIST_SESSION:
        await this.handleList(message, request, sendResponse);
        return true;
      case SessionControlAction.CREATE_SESSION:
        await this.handleCreate(message, request, sendResponse);
        return true;
      case SessionControlAction.SET_ACCESS:
        await this.handleSetAccess(message, request, sendResponse);
        return true;
      case SessionControlAction.SET_MODEL:
        await this.handleSetModel(message, request, sendResponse);
        return true;
      case SessionControlAction.SYNC_MSGS:
        await this.handleSyncMsgs(message, request, sendResponse);
        return true;
      default:
        logger.warn(
          `SessionControlHandler: unknown action=${request.action} from=${message.from}`,
        );
        await this.respond(message, errorResponse(`${request.action}_resp`,
          SessionControlRet.UNKNOWN_ACTION, "unknown_cmd"), sendResponse);
        return true;
    }
  }

  private async handleList(
    message: SessionControlMessage,
    request: SessionControlRequest,
    sendResponse: SendResponse,
  ): Promise<void> {
    if (!this.provider) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.LIST_SESSION_RESP,
          SessionControlRet.INTERNAL_ERROR,
          "session provider is not configured",
        ),
        sendResponse,
      );
      return;
    }

    try {
      const [localSessions, localWorkspaces, rawModelInfo] = await Promise.all([
        this.provider.listSession(),
        this.provider.listWorkspaces?.() ?? [],
        this.provider.getModelInfo?.(),
      ]);
      const modelInfo = this.provider.getModelInfo ? modelInfoResponse(rawModelInfo!) : null;
      const sessions = [];
      for (const session of localSessions) {
        if (!session || typeof session.localSessionId !== "string") continue;
        const sessionId = this.bindings.getSessionId(session.localSessionId);
        if (!sessionId) continue;
        const access = normalizeAccess(session.access);
        if (access === undefined) continue;
        sessions.push({
          sessionid: sessionId,
          work_dir: session.workDir,
          desc: session.desc,
          update_time: session.updateTime,
          access,
          archived: session.archived ?? false,
          origin: session.origin ?? "user",
          ...(typeof session.blank === "boolean" ? { blank: session.blank } : {}),
          ...(session.model === undefined ? {} : { model: sessionSelection(session.model, "model") }),
          ...(session.reasoningLevel === undefined ? {} : { reasoning_level: sessionSelection(session.reasoningLevel, "reasoning level") }),
        });
      }
      const workspaces = [];
      for (const workspace of localWorkspaces) {
        if (!workspace || typeof workspace.id !== "string" || typeof workspace.title !== "string"
          || typeof workspace.path !== "string" || !Number.isSafeInteger(workspace.createdAt)
          || !Array.isArray(workspace.sessionIds)) {
          continue;
        }
        const sessionIds = [...new Set(workspace.sessionIds
          .filter((localSessionId): localSessionId is string => typeof localSessionId === "string")
          .map((localSessionId) => this.bindings.getSessionId(localSessionId))
          .filter((sessionId): sessionId is string => sessionId !== ""))];
        workspaces.push({
          id: workspace.id,
          title: workspace.title,
          path: workspace.path,
          created_at: workspace.createdAt,
          session_ids: sessionIds,
        });
      }
      const digest = sessionListDigest(sessions, workspaces, modelInfo);
      const unchanged = request.digest === digest;
      await this.respond(
        message,
        successResponse(SessionControlAction.LIST_SESSION_RESP, {
          digest,
          ...(unchanged ? {} : { model_info: modelInfo }),
          sessions: unchanged ? [] : sessions,
          workspaces: unchanged ? [] : workspaces,
        }),
        sendResponse,
      );
    } catch (err) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.LIST_SESSION_RESP,
          SessionControlRet.INTERNAL_ERROR,
          `list session failed: ${String(err)}`,
        ),
        sendResponse,
      );
    }
  }

  private async handleCreate(
    message: SessionControlMessage,
    request: Record<string, unknown>,
    sendResponse: SendResponse,
  ): Promise<void> {
    const sessionId = normalizeSessionId(request.sessionid);
    if (!sessionId) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.CREATE_SESSION_RESP,
          SessionControlRet.INVALID_REQUEST,
          "sessionid is required",
        ),
        sendResponse,
      );
      return;
    }
    if (sessionId === CONTROL_SESSION_ID) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.CREATE_SESSION_RESP,
          SessionControlRet.INVALID_REQUEST,
          `${CONTROL_SESSION_ID} is reserved for control messages`,
        ),
        sendResponse,
      );
      return;
    }

    const workDir = normalizeWorkDir(request.work_dir);
    if (!workDir) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.CREATE_SESSION_RESP,
          SessionControlRet.INVALID_REQUEST,
          "work_dir is required",
        ),
        sendResponse,
      );
      return;
    }

    const existing = this.bindings.getBindingBySession(sessionId);
    if (existing) {
      if (!existing.enabled) this.bindings.bind(existing.localSessionId, sessionId);
      await this.respond(
        message,
        successResponse(SessionControlAction.CREATE_SESSION_RESP, { sessionid: sessionId }),
        sendResponse,
      );
      return;
    }

    if (!this.provider) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.CREATE_SESSION_RESP,
          SessionControlRet.CREATE_FAILED,
          "session provider is not configured",
        ),
        sendResponse,
      );
      return;
    }

    let createPromise = this.pendingCreates.get(sessionId);
    if (!createPromise) {
      const options: CreateSessionOptions = {};
      for (const [wire, local] of [["model", "model"], ["reasoning_level", "reasoningLevel"]] as const) {
        if (request[wire] === undefined) continue;
        if (!validModelId(request[wire])) {
          await this.respond(message, errorResponse(SessionControlAction.CREATE_SESSION_RESP,
            SessionControlRet.INVALID_REQUEST, `${wire} must be a nonempty string`), sendResponse);
          return;
        }
        options[local] = request[wire];
      }
      if (Object.keys(options).length > 0) {
        if (!this.provider.getModelInfo) {
          await this.respond(message, errorResponse(SessionControlAction.CREATE_SESSION_RESP,
            SessionControlRet.UNSUPPORTED_OPERATION, "plugin does not support model selection"), sendResponse);
          return;
        }
        let info: ModelInfoResponse | undefined;
        let catalogError: unknown;
        try { info = modelInfoResponse(await this.provider.getModelInfo()); }
        catch (err) { catalogError = err; }
        // The catalog lookup yields: another request may have completed creation meanwhile.
        const bound = this.bindings.getBindingBySession(sessionId);
        if (bound) {
          if (!bound.enabled) this.bindings.bind(bound.localSessionId, sessionId);
          await this.respond(message, successResponse(SessionControlAction.CREATE_SESSION_RESP, { sessionid: sessionId }), sendResponse);
          return;
        }
        createPromise = this.pendingCreates.get(sessionId);
        if (!createPromise && info === undefined) {
          await this.respond(message, errorResponse(SessionControlAction.CREATE_SESSION_RESP,
            SessionControlRet.CREATE_FAILED, `get model info failed: ${String(catalogError)}`), sendResponse);
          return;
        }
        if (!createPromise && options.model !== undefined) {
          const model = info!.models.find((entry) => entry.id === options.model);
          const error = !model ? `unsupported model: ${options.model}`
            : options.reasoningLevel !== undefined && !model.reasoning_levels.includes(options.reasoningLevel)
              ? `unsupported reasoning_level for model ${options.model}: ${options.reasoningLevel}` : undefined;
          if (error) {
            await this.respond(message, errorResponse(SessionControlAction.CREATE_SESSION_RESP,
              SessionControlRet.INVALID_REQUEST, error), sendResponse);
            return;
          }
        }
      }
      if (!createPromise) {
        createPromise = this.createAndBind(sessionId, workDir, Object.keys(options).length ? options : undefined);
        this.pendingCreates.set(sessionId, createPromise);
      }
    }

    try {
      await createPromise;
      await this.respond(
        message,
        successResponse(SessionControlAction.CREATE_SESSION_RESP, { sessionid: sessionId }),
        sendResponse,
      );
    } catch (err) {
      const ret = err instanceof SessionBindingConflictError
        ? SessionControlRet.INVALID_REQUEST
        : SessionControlRet.CREATE_FAILED;
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.CREATE_SESSION_RESP,
          ret,
          `create session failed: ${String(err)}`,
        ),
        sendResponse,
      );
    } finally {
      if (this.pendingCreates.get(sessionId) === createPromise) {
        this.pendingCreates.delete(sessionId);
      }
    }
  }

  private async createAndBind(sessionId: string, workDir: string, options?: CreateSessionOptions): Promise<string> {
    const localSessionId = options === undefined
      ? await this.provider!.createSession(workDir)
      : await this.provider!.createSession(workDir, options);
    const normalizedLocalId = normalizeSessionId(localSessionId);
    if (!normalizedLocalId) throw new Error("createSession returned an empty localSessionId");
    this.bindings.bind(normalizedLocalId, sessionId);
    return sessionId;
  }

  private async handleSetModel(
    message: SessionControlMessage,
    request: Record<string, unknown>,
    sendResponse: SendResponse,
  ): Promise<void> {
    const action = SessionControlAction.SET_MODEL_RESP;
    const fail = (ret: number, errmsg: string) => this.respond(message, errorResponse(action, ret, errmsg), sendResponse);
    const sessionId = normalizeSessionId(request.sessionid);
    if (!sessionId || sessionId === CONTROL_SESSION_ID) {
      await fail(SessionControlRet.INVALID_REQUEST, "a non-reserved sessionid is required");
      return;
    }
    if (!validModelId(request.model)
      || (request.reasoning_level !== undefined && !validModelId(request.reasoning_level))) {
      await fail(SessionControlRet.INVALID_REQUEST, "model is required; model and reasoning_level must be nonempty strings");
      return;
    }
    const binding = this.bindings.getBindingBySession(sessionId);
    if (!binding) {
      await fail(SessionControlRet.INVALID_SESSION_ID, "sessionid is not bound");
      return;
    }
    if (!this.provider?.setModel || !this.provider.getModelInfo) {
      await fail(SessionControlRet.UNSUPPORTED_OPERATION, "plugin does not support updating session models");
      return;
    }
    try {
      const info = modelInfoResponse(await this.provider.getModelInfo());
      const model = info.models.find((entry) => entry.id === request.model);
      if (!model || (request.reasoning_level !== undefined && !model.reasoning_levels.includes(request.reasoning_level as string))) {
        await fail(SessionControlRet.INVALID_REQUEST, "unsupported model or reasoning_level");
        return;
      }
      await this.provider.setModel(binding.localSessionId, {
        model: request.model,
        ...(request.reasoning_level === undefined ? {} : { reasoningLevel: request.reasoning_level as string }),
      });
      await this.respond(message, successResponse(action, { sessionid: sessionId }), sendResponse);
    } catch (error) {
      await fail(SessionControlRet.SET_MODEL_FAILED, `set model failed: ${String(error)}`);
    }
  }

  private async handleSetAccess(
    message: SessionControlMessage,
    request: Record<string, unknown>,
    sendResponse: SendResponse,
  ): Promise<void> {
    const sessionId = normalizeSessionId(request.sessionid);
    if (!sessionId || sessionId === CONTROL_SESSION_ID) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.SET_ACCESS_RESP,
          SessionControlRet.INVALID_REQUEST,
          sessionId === CONTROL_SESSION_ID
            ? `${CONTROL_SESSION_ID} is reserved for control messages`
            : "sessionid is required",
        ),
        sendResponse,
      );
      return;
    }

    const access = normalizeAccess(request.access);
    if (access === undefined) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.SET_ACCESS_RESP,
          SessionControlRet.INVALID_ACCESS,
          "access must be an integer in [0, 2]",
        ),
        sendResponse,
      );
      return;
    }

    const binding = this.bindings.getBindingBySession(sessionId);
    if (!binding) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.SET_ACCESS_RESP,
          SessionControlRet.INVALID_SESSION_ID,
          "sessionid is not bound",
        ),
        sendResponse,
      );
      return;
    }
    if (!this.provider) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.SET_ACCESS_RESP,
          SessionControlRet.SET_ACCESS_FAILED,
          "session provider is not configured",
        ),
        sendResponse,
      );
      return;
    }

    try {
      await this.provider.setAccess(binding.localSessionId, access);
      await this.respond(
        message,
        successResponse(SessionControlAction.SET_ACCESS_RESP, { sessionid: sessionId, access }),
        sendResponse,
      );
    } catch (err) {
      await this.respond(
        message,
        errorResponse(
          SessionControlAction.SET_ACCESS_RESP,
          SessionControlRet.SET_ACCESS_FAILED,
          `set access failed: ${String(err)}`,
        ),
        sendResponse,
      );
    }
  }

  /**
   * sync_msgs: upload one session's local history. Replies `start` once the
   * request is accepted, then `finish` with `success` or `fail` after the
   * upload. Invalid requests get a single `finish` + `fail` and no `start`.
   *
   * The upload runs in the background after `start`: control messages arrive
   * on the shared getUpdates loop, so awaiting it here would stall inbound
   * messages of every session until the upload ends.
   */
  private async handleSyncMsgs(
    message: SessionControlMessage,
    request: Record<string, unknown>,
    sendResponse: SendResponse,
  ): Promise<void> {
    const sessionId = normalizeSessionId(request.sessionid);
    const finishFail = async (ret: number, errmsg: string): Promise<void> => {
      await this.respond(
        message,
        {
          ...errorResponse(SessionControlAction.SYNC_MSGS_RESP, ret, errmsg),
          ...(sessionId ? { sessionid: sessionId } : {}),
          status: SyncMsgsStatus.FINISH,
          result: SyncMsgsResult.FAIL,
        },
        sendResponse,
      );
    };

    if (!sessionId || sessionId === CONTROL_SESSION_ID) {
      await finishFail(
        SessionControlRet.INVALID_REQUEST,
        sessionId === CONTROL_SESSION_ID
          ? `${CONTROL_SESSION_ID} is reserved for control messages`
          : "sessionid is required",
      );
      return;
    }
    const localSessionId = this.bindings.getLocalSessionId(sessionId);
    if (!localSessionId) {
      await finishFail(SessionControlRet.INVALID_SESSION_ID, "sessionid is not bound");
      return;
    }
    if (!this.provider?.listHistoryMessages || !this.uploadHistory) {
      await finishFail(SessionControlRet.INTERNAL_ERROR, "history sync is not configured");
      return;
    }
    if (this.activeSyncs.has(sessionId)) {
      await finishFail(SessionControlRet.SYNC_IN_PROGRESS, "sync is already in progress for this session");
      return;
    }

    this.activeSyncs.add(sessionId);
    try {
      await this.respond(
        message,
        successResponse(SessionControlAction.SYNC_MSGS_RESP, {
          sessionid: sessionId,
          status: SyncMsgsStatus.START,
        }),
        sendResponse,
      );
    } catch (err) {
      this.activeSyncs.delete(sessionId);
      throw err;
    }

    const task = this.runSync(message, sessionId, localSessionId, sendResponse, finishFail)
      .catch((err: unknown) => {
        logger.error(`SessionControlHandler: sync_msgs reply failed sessionid=${sessionId} err=${String(err)}`);
      })
      .finally(() => {
        this.activeSyncs.delete(sessionId);
        this.syncTasks.delete(task);
      });
    this.syncTasks.add(task);
  }

  /** Background part of sync_msgs: upload, then reply `finish`. */
  private async runSync(
    message: SessionControlMessage,
    sessionId: string,
    localSessionId: string,
    sendResponse: SendResponse,
    finishFail: (ret: number, errmsg: string) => Promise<void>,
  ): Promise<void> {
    let failure: string | undefined;
    try {
      failure = await this.uploadSessionHistory(sessionId, localSessionId);
    } catch (err) {
      failure = `sync failed: ${String(err)}`;
    }
    if (failure !== undefined) {
      logger.warn(`SessionControlHandler: sync_msgs failed sessionid=${sessionId} reason=${failure}`);
      await finishFail(SessionControlRet.SYNC_FAILED, failure);
      return;
    }
    await this.respond(
      message,
      successResponse(SessionControlAction.SYNC_MSGS_RESP, {
        sessionid: sessionId,
        status: SyncMsgsStatus.FINISH,
        result: SyncMsgsResult.SUCCESS,
      }),
      sendResponse,
    );
  }

  /** Upload local history in time order; returns a failure reason, or undefined on success. */
  private async uploadSessionHistory(sessionId: string, localSessionId: string): Promise<string | undefined> {
    const messages = [...await this.provider!.listHistoryMessages!(localSessionId)]
      .sort((left, right) => left.create_time_ms - right.create_time_ms
        || (left.client_id < right.client_id ? -1 : left.client_id > right.client_id ? 1 : 0));
    logger.info(`SessionControlHandler: sync_msgs sessionid=${sessionId} messages=${messages.length}`);

    const batches = splitHistoryBatches(messages);
    for (let index = 0; index < batches.length; index += 1) {
      const errcode = await this.uploadHistory!(sessionId, batches[index]);
      if (errcode !== 0) {
        return `upload failed: ${String(errcode)} at batch ${String(index)}`;
      }
    }
    return undefined;
  }

  private async respond(
    message: SessionControlMessage,
    response: SessionControlResponse,
    sendResponse: SendResponse,
  ): Promise<void> {
    await sendResponse({
      to: message.from,
      text: JSON.stringify(response),
      contextToken: message.contextToken,
      groupId: message.groupId,
    });
  }
}

/**
 * Split history into upload batches bounded by both message count and
 * serialized size. A single oversized message still gets its own batch.
 */
export function splitHistoryBatches(messages: readonly ImportHistoryMessage[]): ImportHistoryMessage[][] {
  const batches: ImportHistoryMessage[][] = [];
  let current: ImportHistoryMessage[] = [];
  let currentBytes = 0;
  for (const message of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    const full = current.length >= HISTORY_UPLOAD_BATCH_SIZE
      || (current.length > 0 && currentBytes + bytes > HISTORY_UPLOAD_BATCH_BYTES);
    if (full) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(message);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
