import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip, gzipSync } from "node:zlib";
import { Agent } from "undici";

import { stringifyWithBigInt } from "../util/json.js";

import { loadConfigBotAgent, loadConfigRouteTag } from "../auth/accounts.js";
import { logger } from "../util/logger.js";
import { redactUrl } from "../util/redact.js";
import { groupKeyHeaders } from "../util/route-headers.js";

import type {
  BaseInfo,
  GetUploadUrlReq,
  GetUploadUrlResp,
  GetUpdatesReq,
  GetUpdatesResp,
  ImportHistoryMsgsReq,
  ImportHistoryMsgsResp,
  InitStreamReq,
  InitStreamResp,
  NotifyStopResp,
  NotifyStartResp,
  SendMessageReq,
  SendTypingReq,
  SyncStreamReq,
  SyncStreamResp,
  GetConfigResp,
  SessionCompleteReq,
  SessionCompleteResp,
  LogoutReq,
  LogoutResp,
  BeatResp,
  GetLastBeatReq,
  GetLastBeatResp,
} from "./types.js";

export type HermitKitApiOptions = {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  /** Long-poll timeout for getUpdates (server may hold the request up to this). */
  longPollTimeoutMs?: number;
  /**
   * Account identifier; used by stream WebSocket to key the per-account connection pool
   * and to derive a stable X-WECHAT-UIN. HTTP API path ignores this field.
   */
  accountId?: string;
};

// ---------------------------------------------------------------------------
// BaseInfo — attached to every outgoing CGI request
// ---------------------------------------------------------------------------

interface PackageJson {
  name?: string;
  version?: string;
  ilink_appid?: string;
}

/**
 * Identify whether a parsed package.json belongs to this SDK.
 *
 * The walk-up search may pass through unrelated `package.json` files
 * (e.g. nested `node_modules/<dep>/package.json`); only ours is accepted.
 */
function isOwnPackageJson(parsed: PackageJson): boolean {
  if (parsed.ilink_appid !== undefined) return true;
  return (
    typeof parsed.name === "string" &&
    parsed.name.includes("@hermitkit/hermitkit-channel-sdk")
  );
}

/**
 * Walk up from `startDir` searching for the SDK's own `package.json`.
 *
 * Resilient to differing layouts between dev (TS source under `src/`) and
 * publish (compiled output under `dist/`) by not assuming a fixed depth.
 */
export function readPackageJsonFromDir(startDir: string): PackageJson {
  try {
    let dir = startDir;
    const { root } = path.parse(dir);
    while (dir && dir !== root) {
      const candidate = path.join(dir, "package.json");
      if (fs.existsSync(candidate)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8")) as PackageJson;
          if (isOwnPackageJson(parsed)) {
            return parsed;
          }
        } catch {
          // Malformed package.json — keep walking up.
        }
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Fall through to empty default.
  }
  return {};
}

function readPackageJson(): PackageJson {
  return readPackageJsonFromDir(path.dirname(fileURLToPath(import.meta.url)));
}

const pkg = readPackageJson();

const CHANNEL_VERSION = pkg.version ?? "unknown";

/** iLink-App-Id: 直接读取 package.json 顶层 ilink_appid 字段。 */
const ILINK_APP_ID: string = pkg.ilink_appid ?? "";

/**
 * iLink-App-ClientVersion: uint32 encoded as 0x00MMNNPP
 * High 8 bits fixed to 0; remaining bits: major<<16 | minor<<8 | patch.
 * e.g. "1.0.11" -> 0x0001000B = 65547
 */
function buildClientVersion(version: string): number {
  const parts = version.split(".").map((p) => parseInt(p, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

const ILINK_APP_CLIENT_VERSION: number = buildClientVersion(pkg.version ?? "0.0.0");

/**
 * Default `bot_agent` value used when the upstream app does not declare one.
 * Mirrors the role of HTTP `User-Agent`'s implicit "no UA" fallback.
 */
const DEFAULT_BOT_AGENT = "HermitKit";

/** Maximum length (bytes) of the sanitized `bot_agent` string. */
const BOT_AGENT_MAX_LEN = 256;

/**
 * Sanitize a user-supplied `botAgent` config value into a wire-safe string.
 *
 * Grammar (UA-style):
 *   bot_agent = product *( SP product )
 *   product   = name "/" version [ SP "(" comment ")" ]
 *   name      = 1*32( ALPHA / DIGIT / "_" / "." / "-" )
 *   version   = 1*32( ALPHA / DIGIT / "_" / "." / "+" / "-" )
 *   comment   = 1*64( printable ASCII minus "(" ")" )
 *
 * Tokens that fail to parse are dropped silently (no partial tokens kept).
 * Returns `DEFAULT_BOT_AGENT` when the input is empty / all tokens dropped /
 * the result exceeds the length cap after truncation.
 */
export function sanitizeBotAgent(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return DEFAULT_BOT_AGENT;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_BOT_AGENT;

  const productRe = /^[A-Za-z0-9_.\-]{1,32}\/[A-Za-z0-9_.+\-]{1,32}$/;
  const commentCharRe = /^[\x20-\x27\x2A-\x7E]{1,64}$/;

  // Tokenize on whitespace, but keep `(comment)` glued to the preceding product.
  // Strategy: split by spaces, then re-attach any token that starts with "(".
  const rawTokens = trimmed.split(/\s+/);
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (tok.startsWith("(") && !tok.endsWith(")")) {
      // Multi-word comment; greedily collect until we find the closing ")".
      let acc = tok;
      while (i + 1 < rawTokens.length && !acc.endsWith(")")) {
        i += 1;
        acc += " " + rawTokens[i];
      }
      tokens.push(acc);
    } else {
      tokens.push(tok);
    }
  }

  const accepted: string[] = [];
  let pendingProduct: string | null = null;
  for (const tok of tokens) {
    if (tok.startsWith("(") && tok.endsWith(")")) {
      const inner = tok.slice(1, -1);
      if (pendingProduct && commentCharRe.test(inner)) {
        accepted.push(`${pendingProduct} (${inner})`);
        pendingProduct = null;
      } else {
        if (pendingProduct) {
          accepted.push(pendingProduct);
          pendingProduct = null;
        }
      }
      continue;
    }
    if (pendingProduct) {
      accepted.push(pendingProduct);
      pendingProduct = null;
    }
    if (productRe.test(tok)) {
      pendingProduct = tok;
    }
  }
  if (pendingProduct) accepted.push(pendingProduct);

  if (accepted.length === 0) return DEFAULT_BOT_AGENT;

  const joined = accepted.join(" ");
  if (Buffer.byteLength(joined, "utf-8") <= BOT_AGENT_MAX_LEN) return joined;

  // Truncate by dropping trailing tokens until under the cap.
  const truncated: string[] = [];
  let len = 0;
  for (const t of accepted) {
    const add = (truncated.length === 0 ? 0 : 1) + Buffer.byteLength(t, "utf-8");
    if (len + add > BOT_AGENT_MAX_LEN) break;
    truncated.push(t);
    len += add;
  }
  return truncated.length > 0 ? truncated.join(" ") : DEFAULT_BOT_AGENT;
}

/** Build the `base_info` payload included in every API request. */
export function buildBaseInfo(): BaseInfo {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: sanitizeBotAgent(loadConfigBotAgent()),
  };
}

/** Default timeout for long-poll getUpdates requests. */
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
/** Default timeout for regular API requests (sendMessage, getUploadUrl). */
const DEFAULT_API_TIMEOUT_MS = 15_000;
/** Default timeout for lightweight API requests (getConfig, sendTyping). */
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;

// These backends can share an origin, but must not share TCP connections.
// Each agent still keeps its own per-origin connections alive for reuse.
const appsvrHttpAgent = new Agent();
const clawbridgeHttpAgent = new Agent();

function apiDispatcher(url: URL): Agent | undefined {
  if (url.pathname.startsWith("/ilink/ilinkapp/weclaw/")) return appsvrHttpAgent;
  if (url.pathname.startsWith("/ilink/clawbridge/")) return clawbridgeHttpAgent;
  // QR login and other callers retain the host application's default transport.
  return undefined;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

/** X-WECHAT-UIN header: random uint32 -> decimal string -> base64. */
function randomProtocolUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

/** Shared by HTTP requests and the inner HTTP envelopes on stream sockets. */
function buildCommonHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
  const routeTag = loadConfigRouteTag();
  if (routeTag) {
    headers.SKRouteTag = routeTag;
  }
  return { ...headers, ...groupKeyHeaders() };
}

function buildHeaders(opts: { token?: string }): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomProtocolUin(),
    ...buildCommonHeaders(),
  };
  if (opts.token?.trim()) {
    headers.Authorization = `Bearer ${opts.token.trim()}`;
  }
  logger.debug(
    `requestHeaders: ${JSON.stringify({ ...headers, Authorization: headers.Authorization ? "Bearer ***" : undefined })}`,
  );
  return headers;
}

/** HTTP errors carry their status so background callers can classify retries. */
export class ApiHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiHttpError";
  }
}

/** A request could not finish because of a transport failure or timeout. */
export class ApiNetworkError extends Error {
  constructor(cause: unknown) {
    super(describeFetchError(cause), { cause });
    this.name = "ApiNetworkError";
  }
}

/**
 * GET fetch wrapper: send a GET request to an iLink API endpoint.
 * When `timeoutMs` is set, the request is aborted after that many milliseconds.
 * Query parameters should already be encoded in `endpoint`.
 * Returns the raw response text on success; throws on HTTP error or (if used) timeout abort.
 */
export async function apiGetFetch(params: {
  baseUrl: string;
  endpoint: string;
  timeoutMs?: number;
  label: string;
}): Promise<string> {
  const base = ensureTrailingSlash(params.baseUrl);
  const url = new URL(params.endpoint, base);
  const hdrs = buildCommonHeaders();
  logger.debug(`GET ${redactUrl(url.toString())}`);

  const timeoutMs = params.timeoutMs;
  const controller =
    timeoutMs != null && timeoutMs > 0 ? new AbortController() : undefined;
  const t =
    controller != null && timeoutMs != null
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const dispatcher = apiDispatcher(url);
    const requestInit = {
      method: "GET",
      headers: hdrs,
      ...(dispatcher ? { dispatcher } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    };
    // Node typings can describe a newer Undici dispatcher than the Node 22-compatible agent.
    const res = await fetch(url.toString(), requestInit as RequestInit);
    if (t !== undefined) clearTimeout(t);
    const rawText = await res.text();
    logger.debug(`${params.label} status=${res.status} responseBytes=${Buffer.byteLength(rawText)}`);
    if (!res.ok) {
      throw new ApiHttpError(res.status, `${params.label} ${res.status}`);
    }
    return rawText;
  } catch (err) {
    if (t !== undefined) clearTimeout(t);
    throw err;
  }
}

/**
 * Common fetch wrapper: POST JSON to an iLink API endpoint.
 * When `timeoutMs` is provided, the request is aborted after that many milliseconds.
 * When omitted, no client-side timeout is applied (relies on OS/TCP stack).
 * `abortSignal` cancels the request, including reading its response body.
 * Returns the raw response text on success; throws on HTTP error or timeout.
 * `onExchange`, when given, receives the redacted request and the raw
 * response (or error) once the call settles, for diagnostics.
 */
export async function apiPostFetch(params: {
  baseUrl: string;
  endpoint: string;
  body: string;
  token?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  label: string;
  onExchange?: (exchange: ApiExchange) => void;
  /** @deprecated Request logs contain metadata only. */
  redactRequestBody?: boolean;
}): Promise<string> {
  const base = ensureTrailingSlash(params.baseUrl);
  const url = new URL(params.endpoint, base);
  const hdrs = buildHeaders({ token: params.token });
  const requestBytes = Buffer.byteLength(params.body);
  logger.debug(`POST ${redactUrl(url.toString())} requestBytes=${requestBytes}`);

  const startedAt = Date.now();
  let reported = false;
  const report = (result: { status?: number; responseHeaders?: Record<string, string>; responseBody?: string; error?: string }): void => {
    if (!params.onExchange || reported) return;
    reported = true;
    try {
      params.onExchange({
        method: "POST",
        url: redactUrl(url.toString()),
        requestHeaders: { ...hdrs, ...(hdrs.Authorization ? { Authorization: "Bearer ***" } : {}) },
        requestBytes,
        startedAt,
        durationMs: Date.now() - startedAt,
        ...result,
      });
    } catch {
      logger.warn(`${params.label} onExchange failed (ignored)`);
    }
  };

  const controller =
    params.timeoutMs !== undefined ? new AbortController() : undefined;
  const t =
    controller != null && params.timeoutMs !== undefined
      ? setTimeout(() => controller.abort(), params.timeoutMs)
      : undefined;
  const signal = params.abortSignal && controller
    ? AbortSignal.any([params.abortSignal, controller.signal])
    : params.abortSignal ?? controller?.signal;
  try {
    signal?.throwIfAborted();
    const dispatcher = apiDispatcher(url);
    const requestInit = {
      method: "POST",
      headers: hdrs,
      body: params.body,
      ...(dispatcher ? { dispatcher } : {}),
      ...(signal ? { signal } : {}),
    };
    const res = await fetch(url.toString(), requestInit as RequestInit);
    const rawText = await res.text();
    logger.debug(`${params.label} status=${res.status} responseBytes=${Buffer.byteLength(rawText)} durationMs=${Date.now() - startedAt}`);
    report({ status: res.status, responseHeaders: Object.fromEntries(res.headers.entries()), responseBody: rawText });
    if (!res.ok) {
      throw new ApiHttpError(res.status, `${params.label} ${res.status}`);
    }
    return rawText;
  } catch (err) {
    report({ error: params.abortSignal?.aborted ? "request cancelled"
      : controller?.signal.aborted ? `timeout after ${String(params.timeoutMs)}ms` : describeFetchError(err) });
    throw err;
  } finally {
    if (t !== undefined) clearTimeout(t);
  }
}

/**
 * Node's fetch wraps DNS/TCP/TLS failures as `TypeError: fetch failed` and
 * keeps the real reason in `cause`; include it so diagnostics are actionable.
 */
function describeFetchError(err: unknown): string {
  const base = String(err);
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause === undefined || cause === null) return base;
  const record = cause as { code?: unknown; message?: unknown };
  const code = typeof record.code === "string" ? record.code : "";
  const message = typeof record.message === "string" ? record.message : String(cause);
  return `${base} (cause: ${[code, message].filter(Boolean).join(" ")})`;
}

/** One HTTP request/response pair reported by `apiPostFetch` for diagnostics. */
export interface ApiExchange {
  method: "POST";
  /** URL without query string. */
  url: string;
  /** Request headers with the bot token masked. */
  requestHeaders: Record<string, string>;
  requestBytes: number;
  startedAt: number;
  durationMs: number;
  /** Absent when no response arrived (network error / timeout). */
  status?: number;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  error?: string;
}

/**
 * Long-poll getUpdates. Server should hold the request until new messages or timeout.
 *
 * On client-side timeout (no server response within timeoutMs), returns an empty response
 * with ret=0 so the caller can simply retry. This is normal for long-poll.
 * Caller cancellation rejects instead of returning an empty response.
 */
export async function getUpdates(
  params: GetUpdatesReq & {
    baseUrl: string;
    token?: string;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<GetUpdatesResp> {
  const timeout = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
  try {
    const rawText = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: "/ilink/clawbridge/getupdates",
      body: JSON.stringify({
        get_updates_buf: params.get_updates_buf ?? "",
        base_info: buildBaseInfo(),
      }),
      token: params.token,
      timeoutMs: timeout,
      abortSignal: params.abortSignal,
      label: "getUpdates",
    });
    const resp = safeJsonParse<GetUpdatesResp>(rawText, "getUpdates");
    return resp;
  } catch (err) {
    if (params.abortSignal?.aborted) throw err;
    // Long-poll timeout is normal; return empty response so caller can retry
    if (err instanceof Error && err.name === "AbortError") {
      logger.debug(`getUpdates: client-side timeout after ${timeout}ms, returning empty response`);
      return { ret: 0, msgs: [], get_updates_buf: params.get_updates_buf };
    }
    throw err;
  }
}

/** Get a pre-signed CDN upload URL for a file. */
export async function getUploadUrl(
  params: GetUploadUrlReq & HermitKitApiOptions,
): Promise<GetUploadUrlResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/getuploadurl",
    body: JSON.stringify({
      filekey: params.filekey,
      media_type: params.media_type,
      to_user_id: params.to_user_id,
      rawsize: params.rawsize,
      rawfilemd5: params.rawfilemd5,
      filesize: params.filesize,
      thumb_rawsize: params.thumb_rawsize,
      thumb_rawfilemd5: params.thumb_rawfilemd5,
      thumb_filesize: params.thumb_filesize,
      no_need_thumb: params.no_need_thumb,
      aeskey: params.aeskey,
      base_info: buildBaseInfo(),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "getUploadUrl",
  });
  const resp = safeJsonParse<GetUploadUrlResp>(rawText, "getUploadUrl");
  return resp;
}

/** Send a single message downstream. */
export async function sendMessage(
  params: HermitKitApiOptions & { body: SendMessageReq },
): Promise<void> {
  await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/sendmessage",
    body: stringifyWithBigInt({ ...params.body, base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "sendMessage",
  });
}

/** Fetch bot config (includes typing_ticket) for a given user. */
export async function getConfig(
  params: HermitKitApiOptions & { ilinkUserId: string; contextToken?: string },
): Promise<GetConfigResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/getconfig",
    body: JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      context_token: params.contextToken,
      base_info: buildBaseInfo(),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "getConfig",
  });
  const resp = safeJsonParse<GetConfigResp>(rawText, "getConfig");
  return resp;
}

/** Send a typing indicator to a user. */
export async function sendTyping(
  params: HermitKitApiOptions & { body: SendTypingReq },
): Promise<void> {
  await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/sendtyping",
    body: JSON.stringify({ ...params.body, base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "sendTyping",
  });
}

/**
 * Notify the iLink service that this channel client is stopping.
 * Uses a standalone timeout (not the gateway abort signal) so the request can finish
 * after the host has already aborted the long-poll.
 */
export async function notifyStop(params: HermitKitApiOptions): Promise<NotifyStopResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/notifystop",
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    label: "notifyStop",
  });
  return safeJsonParse<NotifyStopResp>(rawText, "notifyStop");
}

/**
 * Exchange a client-generated cli_id for a server-assigned uint64 message_id.
 *
 * Must be called before every sendMessage / stream piece so both the uplink
 * stream and the KV store use the server-issued uint64 as the primary key.
 * The server mapping is stable: the same cli_id always returns the same
 * message_id (idempotent), so it is safe to call from multiple paths
 * (pipeline + deliver fallback) for the same logical message.
 *
 * NOTE: JSON.parse silently truncates uint64 values that exceed Number.MAX_SAFE_INTEGER
 * (~9×10¹⁵). We extract message_id from the raw response text via regex before
 * any JS number conversion, then construct a BigInt to preserve all 64 bits.
 */
export async function genMessageIdWithCliId(params: {
  baseUrl: string;
  token?: string;
  cliId: string;
  timeoutMs?: number;
}): Promise<bigint> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/genmessageidwithcliid",
    body: JSON.stringify({
      client_id: params.cliId,
      base_info: buildBaseInfo(),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "genMessageIdWithCliId",
  });
  // Parse ret/errmsg via JSON.parse (small integers, no precision concern).
  const resp = safeJsonParse<{ ret?: number; errmsg?: string }>(rawText, "genMessageIdWithCliId");
  if (resp.ret !== undefined && resp.ret !== 0) {
    throw new Error(
      `genMessageIdWithCliId failed: ret=${resp.ret} errmsg=${resp.errmsg ?? ""}`,
    );
  }
  // Extract message_id from raw text to avoid JS number truncation.
  const match = /"message_id"\s*:\s*(\d+)/.exec(rawText);
  return match ? BigInt(match[1]) : 0n;
}

/**
 * Notify the iLink service that this channel client is starting.
 */
export async function notifyStart(params: HermitKitApiOptions & { abortSignal?: AbortSignal }): Promise<NotifyStartResp> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/clawbridge/notifystart",
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_CONFIG_TIMEOUT_MS,
    abortSignal: params.abortSignal,
    label: "notifyStart",
  });
  return safeJsonParse<NotifyStartResp>(rawText, "notifyStart");
}

/** importHistoryMsgs error codes returned in the AppSvr `errcode` field. */
export const ImportHistoryErrcode = {
  OK: 0,
  AUTH_FAILED: 1001,
  INVALID_ARGUMENT: 1002,
  STORAGE_FAILED: 1005,
} as const;

/** Mark this bot as logged out; callers decide when to clear their local binding. */
export async function logout(
  params: HermitKitApiOptions & { body: LogoutReq; abortSignal?: AbortSignal },
): Promise<number> {
  const userid = params.body?.userid;
  if (typeof userid !== "string" || !userid.trim()) throw new Error("logout: userid is required");
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/ilinkapp/weclaw/mini/WeClawLogout",
    body: JSON.stringify({ userid: userid.trim() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    abortSignal: params.abortSignal,
    label: "logout",
  });
  const response = safeJsonParse<unknown>(rawText, "logout");
  if (!response || typeof response !== "object" || !Number.isInteger((response as LogoutResp).errcode)) {
    throw new Error("logout: invalid response errcode");
  }
  return (response as LogoutResp).errcode;
}

/** Record this bot's heartbeat; the server resolves its id from the bot token. */
export async function beat(
  params: HermitKitApiOptions & { abortSignal?: AbortSignal },
): Promise<number> {
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/ilinkapp/weclaw/mini/WeClawBeat",
    body: "{}",
    token: params.token,
    timeoutMs: params.timeoutMs ?? 1_000,
    abortSignal: params.abortSignal,
    label: "beat",
  });
  const response = safeJsonParse<unknown>(rawText, "beat");
  if (!response || typeof response !== "object" || !Number.isInteger((response as BeatResp).errcode)) {
    throw new Error("beat: invalid response errcode");
  }
  return (response as BeatResp).errcode;
}

/** Read the server timestamp, without replacing it with local receipt time. */
export async function getLastBeat(
  params: HermitKitApiOptions & { body: GetLastBeatReq; abortSignal?: AbortSignal },
): Promise<number | undefined> {
  const id = params.body?.id;
  if (typeof id !== "string" || !id.trim()) throw new Error("getLastBeat: id is required");
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/ilinkapp/weclaw/mini/WeClawGetLastBeat",
    body: JSON.stringify({ id: id.trim() }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? 1_000,
    abortSignal: params.abortSignal,
    label: "getLastBeat",
  });
  const response = safeJsonParse<unknown>(rawText, "getLastBeat");
  if (!response || typeof response !== "object" || !Number.isInteger((response as GetLastBeatResp).errcode)) {
    throw new Error("getLastBeat: invalid response errcode");
  }
  const resp = response as GetLastBeatResp;
  if (resp.errcode !== 0) throw new Error(`getLastBeat failed: errcode=${resp.errcode}`);
  if (resp.data === undefined) return undefined;
  if (resp.data === null || typeof resp.data !== "object" || Array.isArray(resp.data)) {
    throw new Error("getLastBeat: invalid response data");
  }
  const rawBeat = resp.data.last_beat_ms;
  if (rawBeat === undefined) return undefined;
  if ((typeof rawBeat !== "number" && typeof rawBeat !== "string") ||
      (typeof rawBeat === "string" && !/^\d+$/.test(rawBeat))) {
    throw new Error("getLastBeat: invalid last_beat_ms");
  }
  const time = Number(rawBeat);
  if (!Number.isSafeInteger(time) || time <= 0) throw new Error("getLastBeat: invalid last_beat_ms");
  return time;
}

/** Report session completion with bot-token headers; only transport failures are retryable. */
export async function sessionComplete(
  params: HermitKitApiOptions & { body: SessionCompleteReq; abortSignal?: AbortSignal },
): Promise<number> {
  let rawText: string;
  let networkFailed = false;
  try {
    rawText = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: "/ilink/ilinkapp/weclaw/mini/WeClawSessionComplete",
      body: JSON.stringify({ session_id: params.body.session_id }),
      token: params.token,
      timeoutMs: params.timeoutMs ?? 1_000,
      abortSignal: params.abortSignal,
      label: "sessionComplete",
      onExchange: (exchange) => { networkFailed = exchange.status === undefined; },
    });
  } catch (error) {
    if (networkFailed && !params.abortSignal?.aborted) throw new ApiNetworkError(error);
    throw error;
  }
  const resp = safeJsonParse<unknown>(rawText, "sessionComplete");
  if (!resp || typeof resp !== "object" || !Number.isInteger((resp as SessionCompleteResp).errcode)) {
    throw new Error("sessionComplete: invalid response errcode");
  }
  return (resp as SessionCompleteResp).errcode;
}

const gzipAsync = promisify(gzip);
const HISTORY_IMPORT_GZIP_OPTIONS = { level: 6 };

/** AppSvr's bytes field contains gzip data, represented as Base64 in HTTP JSON. */
function serializeHistoryImportRequest(sessionId: string, compressedMessages: Buffer): string {
  return JSON.stringify({
    session_id: sessionId,
    encoded: true,
    compression: "gzip",
    encoded_messages: compressedMessages.toString("base64"),
  });
}

/**
 * Upload one batch of historical messages for a protocol session
 * (HermitKit AppSvr WeClawImportHistoryMsgsNew, bot token auth).
 * The message array is serialized to UTF-8 JSON, gzip-compressed, then sent as
 * Base64 in `encoded_messages`, with `encoded: true` and `compression: "gzip"`.
 *
 * Returns the AppSvr `errcode`; 0 means every message is stored or already
 * existed. HTTP/transport failures throw.
 */
export async function importHistoryMsgs(
  params: HermitKitApiOptions & { body: ImportHistoryMsgsReq; onExchange?: (exchange: ApiExchange) => void },
): Promise<number> {
  const compressedMessages = await gzipAsync(stringifyWithBigInt(params.body.messages), HISTORY_IMPORT_GZIP_OPTIONS);
  const rawText = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: "/ilink/ilinkapp/weclaw/mini/WeClawImportHistoryMsgsNew",
    body: serializeHistoryImportRequest(params.body.session_id, compressedMessages),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    label: "importHistoryMsgs",
    ...(params.onExchange ? { onExchange: params.onExchange } : {}),
  });
  const resp = rawText.trim() ? safeJsonParse<ImportHistoryMsgsResp>(rawText, "importHistoryMsgs") : {};
  const errcode = Number(resp.errcode ?? 0);
  return Number.isFinite(errcode) ? errcode : ImportHistoryErrcode.STORAGE_FAILED;
}

/** A fully built HTTP request, including the real bot token. */
export interface ApiRequestSpec {
  method: "POST";
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Build the exact HTTP request `importHistoryMsgs` would
 * send, without sending it. The Authorization header carries the real bot
 * token so the request can be replayed manually (e.g. with curl).
 */
export function buildImportHistoryMsgsRequest(
  params: { baseUrl: string; token?: string; body: ImportHistoryMsgsReq },
): ApiRequestSpec {
  const url = new URL("/ilink/ilinkapp/weclaw/mini/WeClawImportHistoryMsgsNew", ensureTrailingSlash(params.baseUrl));
  return {
    method: "POST",
    url: url.toString(),
    headers: buildHeaders({ token: params.token }),
    body: serializeHistoryImportRequest(params.body.session_id,
      gzipSync(stringifyWithBigInt(params.body.messages), HISTORY_IMPORT_GZIP_OPTIONS)),
  };
}

// ---------------------------------------------------------------------------
// Stream protocol (WebSocket: web_init_stream / web_sync_stream)
// ---------------------------------------------------------------------------
//
// Stream RPCs use a persistent WebSocket connection with HTTP-envelope-style
// request/reply (each message carries cmd + seq + http{...} + content). A
// per-account connection pool keys on baseUrl origin + accountId, so multiple
// concurrent accounts each get their own WS. Auto-reconnect uses exponential
// backoff. All other (non-stream) APIs continue to go over HTTP POST.

/** Default timeout for stream WebSocket requests. */
const DEFAULT_STREAM_TIMEOUT_MS = 15_000;
/** Initial reconnect delay; doubles up to WS_RECONNECT_MAX_MS. */
const WS_RECONNECT_BASE_MS = 1_000;
/** Max reconnect delay cap. */
const WS_RECONNECT_MAX_MS = 30_000;

export function safeJsonParse<T>(rawText: string, label: string): T {
  if (!rawText || !rawText.trim()) {
    logger.error(`${label}: empty response body`);
    throw new Error(`${label}: server returned empty response`);
  }
  try {
    return JSON.parse(rawText) as T;
  } catch {
    logger.error(`${label}: invalid JSON response, responseBytes=${Buffer.byteLength(rawText)}`);
    throw new SyntaxError(`${label}: invalid JSON response`);
  }
}

/** Convert http(s) baseUrl to ws(s) URL. */
function buildWsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/**
 * Stable X-WECHAT-UIN derived from accountId (sha256 -> uint32 -> decimal -> base64).
 * Without accountId, falls back to random (matches the legacy behavior of buildHeaders).
 */
function streamProtocolUin(accountId?: string): string {
  const id = accountId?.trim();
  const uint32 = id
    ? crypto.createHash("sha256").update(id).digest().readUInt32BE(0)
    : crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

/**
 * Build headers for stream WebSocket envelopes. Differs from {@link buildHeaders} in two
 * ways: (1) includes Content-Length for the inner http body, (2) derives UIN from accountId
 * for stable per-account tracing.
 */
function buildStreamHeaders(opts: {
  token?: string;
  body: string;
  accountId?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "Content-Length": String(Buffer.byteLength(opts.body, "utf-8")),
    "X-WECHAT-UIN": streamProtocolUin(opts.accountId),
    ...buildCommonHeaders(),
  };
  if (opts.token?.trim()) {
    headers.Authorization = `Bearer ${opts.token.trim()}`;
  }
  return headers;
}

type WsWebSocketInstance = import("node:events").EventEmitter & {
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  readyState: number;
};

type WsWebSocketCtor = new (url: string, options?: { headers: Record<string, string> }) => WsWebSocketInstance;

type PendingRequest = {
  seq: number;
  label: string;
  resolve: (value: string) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/**
 * Persistent WebSocket connection with request/response matching by seq,
 * automatic reconnection on disconnect, and per-request timeout handling.
 *
 * The `ws` package is loaded lazily (dynamic import) so this module can be
 * imported in environments where stream RPCs are never used without forcing
 * the dependency resolution.
 */
class WsConnection {
  private readonly wsUrl: string;
  private ws: WsWebSocketInstance | undefined;
  private WsCtor: WsWebSocketCtor | undefined;
  private connecting: Promise<WsWebSocketInstance> | undefined;
  private seqCounter = Math.floor(Math.random() * 1_000_000);
  private pending = new Map<number, PendingRequest>();
  private closed = false;
  private reconnectAttempt = 0;

  constructor(baseUrl: string) {
    this.wsUrl = buildWsUrl(baseUrl);
  }

  private async loadWsCtor(): Promise<WsWebSocketCtor> {
    if (this.WsCtor) return this.WsCtor;
    // Concat to suppress webpack/static analysis; actual module name is "ws".
    const mod = await import(/* webpackIgnore: true */ "ws" + "");
    this.WsCtor = mod.default as WsWebSocketCtor;
    return this.WsCtor;
  }

  private async ensureConnected(): Promise<WsWebSocketInstance> {
    if (this.ws && this.ws.readyState === 1) return this.ws;
    if (this.connecting) {
      await this.connecting;
      if (this.ws && this.ws.readyState === 1) return this.ws;
    }
    return this.connect();
  }

  private connect(): Promise<WsWebSocketInstance> {
    const p = (async () => {
      const Ctor = await this.loadWsCtor();
      return new Promise<WsWebSocketInstance>((resolve, reject) => {
        logger.debug(`WsConnection: connecting to ${redactUrl(this.wsUrl)}`);
        const ws = new Ctor(this.wsUrl, { headers: groupKeyHeaders() });

        ws.on("open", () => {
          logger.debug(`WsConnection: connected to ${redactUrl(this.wsUrl)}`);
          this.ws = ws;
          this.connecting = undefined;
          this.reconnectAttempt = 0;
          resolve(ws);
        });

        ws.on("message", (data: Buffer | string) => {
          const raw = typeof data === "string" ? data : (data as Buffer).toString("utf-8");
          this.handleMessage(raw);
        });

        ws.on("error", (err: Error) => {
          logger.error(`WsConnection: error ${err.message}`);
          if (this.connecting) {
            this.connecting = undefined;
            reject(err);
          }
        });

        ws.on("close", (code: number, reason: Buffer) => {
          logger.warn(`WsConnection: closed code=${code} reason=${(reason as Buffer).toString()}`);
          this.ws = undefined;
          this.connecting = undefined;
          this.rejectAllPending(new Error(`WebSocket closed code=${code}`));
          if (!this.closed) {
            this.scheduleReconnect();
          }
        });
      });
    })();
    // Callers and background retries share the same observed connection attempt.
    this.connecting = p;
    void p.catch(() => {
      if (this.connecting === p) this.connecting = undefined;
    });
    return p;
  }

  private scheduleReconnect(): void {
    const delay = Math.min(
      WS_RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempt),
      WS_RECONNECT_MAX_MS,
    );
    this.reconnectAttempt += 1;
    logger.debug(`WsConnection: reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);
    setTimeout(() => {
      if (this.closed) return;
      if (this.ws?.readyState === 1) return;
      if (this.connecting) return;
      this.connect().catch((err) => {
        logger.error(`WsConnection: reconnect failed err=${String(err)}`);
      });
    }, delay);
  }

  private handleMessage(raw: string): void {
    logger.debug(`WsConnection: received ${Buffer.byteLength(raw)} bytes`);
    try {
      const resp = JSON.parse(raw) as {
        cmd?: number;
        seq?: number;
        http?: { statusCode?: number };
        content?: string;
      };
      const seq = resp.seq;
      if (seq == null) {
        logger.warn(`WsConnection: message without seq, ignoring`);
        return;
      }
      const req = this.pending.get(seq);
      if (!req) {
        logger.debug(`WsConnection: no pending request for seq=${seq}, ignoring`);
        return;
      }
      this.pending.delete(seq);
      clearTimeout(req.timer);

      const httpStatus = resp.http?.statusCode ?? 200;
      if (httpStatus !== 200) {
        req.reject(
          new ApiHttpError(httpStatus, `${req.label}: server returned HTTP ${httpStatus}`),
        );
        return;
      }
      req.resolve(resp.content ?? "");
    } catch {
      logger.warn("WsConnection: failed to parse message");
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  async send(params: {
    cmd: number;
    path: string;
    host: string;
    headers: Record<string, string>;
    content: string;
    timeoutMs: number;
    label: string;
  }): Promise<string> {
    const ws = await this.ensureConnected();
    this.seqCounter += 1;
    const seq = this.seqCounter;

    const envelope = JSON.stringify({
      cmd: params.cmd,
      product: 0,
      seq,
      http: {
        method: "POST",
        path: params.path,
        header: { HOST: params.host, ...params.headers },
      },
      content: params.content,
    });

    return new Promise<string>((resolve, reject) => {
      const timer =
        params.timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(seq);
              reject(new Error(`${params.label}: WebSocket timeout after ${params.timeoutMs}ms`));
            }, params.timeoutMs)
          : undefined;

      this.pending.set(seq, { seq, label: params.label, resolve, reject, timer });

      logger.debug(`WsConnection: sending seq=${seq} ${params.label} ${envelope.length} bytes`);
      ws.send(envelope);
    });
  }

  destroy(): void {
    this.closed = true;
    this.rejectAllPending(new Error("WsConnection destroyed"));
    this.ws?.close();
    this.ws = undefined;
  }
}

/** Per-account connection pool, keyed by `${origin}#${accountId}` (or origin only). */
const wsConnections = new Map<string, WsConnection>();

function getWsConnection(baseUrl: string, accountId?: string): WsConnection {
  const key = accountId
    ? `${new URL(baseUrl).origin}#${accountId}`
    : new URL(baseUrl).origin;
  let conn = wsConnections.get(key);
  if (!conn) {
    conn = new WsConnection(baseUrl);
    wsConnections.set(key, conn);
  }
  return conn;
}

/**
 * Close pooled stream WebSocket connections.
 *
 * With no arguments every SDK stream connection is closed. Supplying an
 * account/base URL limits the operation to matching pool entries.
 */
export function closeStreamConnections(filter?: {
  baseUrl?: string;
  accountId?: string;
}): void {
  const origin = filter?.baseUrl ? new URL(filter.baseUrl).origin : undefined;
  for (const [key, connection] of wsConnections) {
    const [keyOrigin, keyAccountId] = key.split("#", 2);
    if (origin && keyOrigin !== origin) continue;
    if (filter?.accountId && keyAccountId !== filter.accountId) continue;
    connection.destroy();
    wsConnections.delete(key);
  }
}

/** Internal helper: send one WS request and resolve the inner content. */
async function wsRequestReply(params: {
  baseUrl: string;
  path: string;
  cmd: number;
  content: string;
  token?: string;
  accountId?: string;
  timeoutMs: number;
  label: string;
}): Promise<string> {
  const conn = getWsConnection(params.baseUrl, params.accountId);
  const host = new URL(params.baseUrl).host;
  const headers = buildStreamHeaders({
    token: params.token,
    body: params.content,
    accountId: params.accountId,
  });

  return conn.send({
    cmd: params.cmd,
    path: params.path,
    host,
    headers,
    content: params.content,
    timeoutMs: params.timeoutMs,
    label: params.label,
  });
}

/** Initialize a stream and obtain a stream_ticket. */
export async function initStream(
  params: HermitKitApiOptions & { body: InitStreamReq },
): Promise<InitStreamResp> {
  const t0 = Date.now();
  const content = JSON.stringify(params.body);
  const aid = params.accountId ?? "";
  logger.debug(
    `API initStream: [${aid}] start streamId=${params.body.client_stream_id} businessType=${params.body.business_type}`,
  );
  const rawText = await wsRequestReply({
    baseUrl: params.baseUrl,
    path: "/ilink/base/web_init_stream",
    cmd: 0,
    content,
    token: params.token,
    accountId: params.accountId,
    timeoutMs: params.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS,
    label: "initStream",
  });
  const resp = safeJsonParse<InitStreamResp>(rawText, "initStream");
  logger.debug(
    `API initStream: [${aid}] ok elapsed=${Date.now() - t0}ms ret=${
      resp.base_response?.ret ?? 0
    } ticket=${resp.stream_ticket ? "present" : "none"}`,
  );
  return resp;
}

/** Sync (send / receive) stream pieces. */
export async function syncStream(
  params: HermitKitApiOptions & { body: SyncStreamReq },
): Promise<SyncStreamResp> {
  const t0 = Date.now();
  const pieceCount = params.body.up_piece_list?.length ?? 0;
  const endSeq = params.body.end_up_piece_seq ?? 0;
  const aid = params.accountId ?? "";
  logger.debug(
    `API syncStream: [${aid}] start streamId=${params.body.client_stream_id} pieces=${pieceCount} endSeq=${endSeq}`,
  );
  const content = JSON.stringify(params.body);
  const rawText = await wsRequestReply({
    baseUrl: params.baseUrl,
    path: "/ilink/base/web_sync_stream",
    cmd: 0,
    content,
    token: params.token,
    accountId: params.accountId,
    timeoutMs: params.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS,
    label: "syncStream",
  });
  const resp = safeJsonParse<SyncStreamResp>(rawText, "syncStream");
  logger.debug(
    `API syncStream: [${aid}] ok elapsed=${Date.now() - t0}ms ret=${resp.base_response?.ret ?? 0}`,
  );
  return resp;
}
