import { randomUUID } from "node:crypto";

import { apiGetFetch, apiPostFetch, safeJsonParse } from "../api/api.js";
import { listIndexedHermitKitAccountIds, loadHermitKitAccount, normalizeApiBaseUrl } from "./accounts.js";
import { logger } from "../util/logger.js";
import { redactToken } from "../util/redact.js";

type ActiveLogin = {
  sessionKey: string;
  id: string;
  qrcode: string;
  qrcodeUrl: string;
  multisession: boolean;
  source?: string;
  startedAt: number;
  botToken?: string;
  status?: HermitKitLoginStatus;
  error?: string;
  /** The current effective polling base URL; may be updated on IDC redirect. */
  currentApiBaseUrl?: string;
  /** 待提交的配对码，用户输入后暂存，下次轮询时携带 */
  pendingVerifyCode?: string;
};

const ACTIVE_LOGIN_TTL_MS = 5 * 60_000;
/** Client-side timeout for the long-poll get_qrcode_status request. */
const QR_LONG_POLL_TIMEOUT_MS = 35_000;
/** Avoid an apparently frozen CLI when DNS or the login gateway is unavailable. */
const QR_FETCH_TIMEOUT_MS = 15_000;

/** Default `bot_type` for ilink get_bot_qrcode / get_qrcode_status (this channel build). */
export const DEFAULT_ILINK_BOT_TYPE = "3";

/** QR generation and refresh keep using the original gateway. */
const QR_CODE_BASE_URL = "https://weclaw.weixin.qq.com";

const activeLogins = new Map<string, ActiveLogin>();

interface QRCodeResponse {
  qrcode: string;
  qrcode_img_content: string;
}

export type HermitKitLoginStatus =
  | "wait"
  | "scaned"
  | "confirmed"
  | "expired"
  | "scaned_but_redirect"
  | "need_verifycode"
  | "verify_code_blocked"
  | "binded_redirect";

interface StatusResponse {
  status: HermitKitLoginStatus;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  /** The user ID returned after the mini-program scans the QR code. */
  ilink_user_id?: string;
  /** New host to redirect polling to when status is scaned_but_redirect. */
  redirect_host?: string;
}

function isLoginFresh(login: ActiveLogin): boolean {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

/** Remove all expired entries from the activeLogins map to prevent memory leaks. */
function purgeExpiredLogins(): void {
  for (const [id, login] of activeLogins) {
    if (!isLoginFresh(login)) {
      activeLogins.delete(id);
    }
  }
}

/** 获取本地已登录账号的 bot token 列表，最多返回最新的 10 个。 */
function getLocalBotTokenList(): string[] {
  const accountIds = listIndexedHermitKitAccountIds();
  const tokens: string[] = [];
  // 从最新注册的账号开始取（列表末尾为最新）
  for (let i = accountIds.length - 1; i >= 0 && tokens.length < 10; i--) {
    const data = loadHermitKitAccount(accountIds[i]);
    const token = data?.token?.trim();
    if (token) {
      tokens.push(token);
    }
  }
  return tokens;
}

function appendQrUrlParam(url: string, name: "multisession" | "source", value: string): string {
  const hashIndex = url.indexOf("#");
  const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const parameter = `${name}=${encodeURIComponent(value)}`;
  const pattern = new RegExp(`([?&])${name}=[^&#]*`, "i");
  if (pattern.test(beforeHash)) {
    return `${beforeHash.replace(pattern, (_match, separator: string) => `${separator}${parameter}`)}${hash}`;
  }

  const separator = beforeHash.includes("?")
    ? (beforeHash.endsWith("?") || beforeHash.endsWith("&") ? "" : "&")
    : "?";
  return `${beforeHash}${separator}${parameter}${hash}`;
}

async function fetchQRCode(
  apiBaseUrl: string,
  botType: string,
  multisession = false,
  source?: string,
): Promise<QRCodeResponse> {
  logger.info(`NewFetching QR code from: ${apiBaseUrl} bot_type=${botType} multisession=${multisession}`);
  const localTokenList = getLocalBotTokenList();
  logger.info(`newfetchQRCode: local_token_list count=${localTokenList.length}`);
  const rawText = await apiPostFetch({
    baseUrl: apiBaseUrl,
    endpoint: `/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: JSON.stringify({ local_token_list: localTokenList }),
    timeoutMs: QR_FETCH_TIMEOUT_MS,
    label: "fetchQRCode",
  });
  const response = safeJsonParse<QRCodeResponse>(rawText, "fetchQRCode");
  response.qrcode_img_content = response.qrcode_img_content.replace(
    /(^[a-z][a-z\d+\-.]*:\/\/)clawbridge\./i,
    "$1weclaw.",
  );
  if (multisession) {
    response.qrcode_img_content = appendQrUrlParam(response.qrcode_img_content, "multisession", "1");
  }
  if (source) {
    response.qrcode_img_content = appendQrUrlParam(response.qrcode_img_content, "source", source);
  }
  return response;
}

/** 从 stdin 读取一行用户输入，输出提示语后等待回车确认，返回 trim 后的字符串。 */
async function readVerifyCodeFromStdin(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let input = "";
    const onData = (chunk: Buffer | string) => {
      const str = chunk.toString();
      input += str;
      if (input.includes("\n")) {
        process.stdin.removeListener("data", onData);
        process.stdin.pause();
        resolve(input.trim());
      }
    };
    process.stdin.resume();
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", onData);
  });
}

async function pollQRStatus(apiBaseUrl: string, qrcode: string, verifyCode?: string): Promise<StatusResponse> {
  logger.debug(`Long-poll QR status from: ${apiBaseUrl} qrcode=***`);
  try {
    let endpoint = `/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) {
      endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
    }
    const rawText = await apiGetFetch({
      baseUrl: apiBaseUrl,
      endpoint,
      timeoutMs: QR_LONG_POLL_TIMEOUT_MS,
      label: "pollQRStatus",
    });
    return safeJsonParse<StatusResponse>(rawText, "pollQRStatus");
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      logger.debug(`pollQRStatus: client-side timeout after ${QR_LONG_POLL_TIMEOUT_MS}ms, returning wait`);
      return { status: "wait" };
    }
    // 网关超时（如 Cloudflare 524）或其他网络错误，视为等待状态继续轮询
    logger.warn("pollQRStatus: network/gateway error, will retry");
    return { status: "wait" };
  }
}

/**
 * 在终端展示二维码及备用链接。
 * 供 CLI 登录流程和 MCP Tool 登录流程共同复用。
 */
export async function displayQRCode(qrcodeUrl: string): Promise<void> {
  try {
    const qrterm = await import("qrcode-terminal");
    qrterm.default.generate(qrcodeUrl, { small: true });
    process.stdout.write(`若二维码未能显示或无法使用，你可以访问以下链接以继续：\n`);
    process.stdout.write(`${qrcodeUrl}\n`);
  } catch {
    process.stdout.write(`若二维码未能显示或无法使用，你可以访问以下链接以继续：\n`);
    process.stdout.write(`${qrcodeUrl}\n`);
  }
}

export type HermitKitQrStartResult = {
  qrcodeUrl?: string;
  message: string;
  sessionKey: string;
};

export type HermitKitQrWaitResult = {
  connected: boolean;
  /**
   * Server reported `binded_redirect`: the scanned bot is already bound to
   * this agent instance, so no new credentials are issued and existing
   * local credentials remain valid. Callers should treat this as a successful
   * outcome (semantically "already done") rather than a login failure.
   */
  alreadyConnected?: boolean;
  botToken?: string;
  accountId?: string;
  baseUrl?: string;
  /** The user ID returned by the mini-program login for heartbeat and logout. */
  userId?: string;
  message: string;
};

export async function startHermitKitLoginWithQr(opts: {
  verbose?: boolean;
  force?: boolean;
  accountId?: string;
  apiBaseUrl: string;
  botType?: string;
  /** Add multisession=1 to the URL returned for the mini-program QR code. */
  multisession?: boolean;
  /** Agent name appended as source to the mini-program QR URL, for example "dsh". */
  source?: string;
}): Promise<HermitKitQrStartResult> {
  const sessionKey = opts.accountId || randomUUID();
  const multisession = opts.multisession === true;
  const source = opts.source?.trim() || undefined;

  purgeExpiredLogins();

  const existing = activeLogins.get(sessionKey);
  if (
    !opts.force &&
    existing &&
    isLoginFresh(existing) &&
    existing.qrcodeUrl &&
    existing.multisession === multisession &&
    existing.source === source
  ) {
    return {
      qrcodeUrl: existing.qrcodeUrl,
      message: "二维码已显示，请使用 HermitKit 小程序扫描。",
      sessionKey,
    };
  }

  try {
    const botType = opts.botType || DEFAULT_ILINK_BOT_TYPE;
    logger.info(`Starting HermitKit mini-program login with bot_type=${botType}`);

    const qrResponse = await fetchQRCode(QR_CODE_BASE_URL, botType, multisession, source);
    logger.info(
      `QR code received, qrcode=${redactToken(qrResponse.qrcode)} imgContentLen=${qrResponse.qrcode_img_content?.length ?? 0}`,
    );
    logger.info(`二维码链接: ${qrResponse.qrcode_img_content}`);

    const login: ActiveLogin = {
      sessionKey,
      id: randomUUID(),
      qrcode: qrResponse.qrcode,
      qrcodeUrl: qrResponse.qrcode_img_content,
      multisession,
      source,
      startedAt: Date.now(),
    };

    activeLogins.set(sessionKey, login);

    return {
      qrcodeUrl: qrResponse.qrcode_img_content,
      message: "使用 HermitKit 小程序扫描以下二维码，以继续连接：",
      sessionKey,
    };
  } catch (err) {
    logger.error(`Failed to start HermitKit mini-program login: ${String(err)}`);
    return {
      message: `Failed to start login: ${String(err)}`,
      sessionKey,
    };
  }
}

const MAX_QR_REFRESH_COUNT = 3;

/**
 * 刷新二维码并展示给用户，返回是否成功。
 * 成功时更新 activeLogin 的 qrcode/qrcodeUrl/startedAt。
 */
async function refreshQRCode(
  activeLogin: ActiveLogin,
  botType: string,
  qrRefreshCount: number,
  onQrCode?: (qrcodeUrl: string) => Promise<void> | void,
): Promise<{ success: true } | { success: false; message: string }> {
  logger.info(`waitForHermitKitLogin: refreshing QR code (${qrRefreshCount}/${MAX_QR_REFRESH_COUNT})`);
  try {
    const qrResponse = await fetchQRCode(QR_CODE_BASE_URL, botType, activeLogin.multisession, activeLogin.source);
    activeLogin.qrcode = qrResponse.qrcode;
    activeLogin.qrcodeUrl = qrResponse.qrcode_img_content;
    activeLogin.startedAt = Date.now();
    logger.info(`waitForHermitKitLogin: new QR code obtained qrcode=${redactToken(qrResponse.qrcode)}`);
    if (onQrCode) {
      await onQrCode(qrResponse.qrcode_img_content);
    } else {
      await displayQRCode(qrResponse.qrcode_img_content);
    }
    return { success: true };
  } catch (refreshErr) {
    logger.error(`waitForHermitKitLogin: failed to refresh QR code: ${String(refreshErr)}`);
    return { success: false, message: `刷新二维码失败: ${String(refreshErr)}` };
  }
}

export async function waitForHermitKitLogin(opts: {
  timeoutMs?: number;
  verbose?: boolean;
  sessionKey: string;
  apiBaseUrl: string;
  botType?: string;
  /** Host-provided pairing-code prompt. Defaults to reading stdin. */
  onVerifyCode?: (prompt: string) => Promise<string>;
  /** Called when an expired/blocked QR code is replaced. Defaults to terminal display. */
  onQrCode?: (qrcodeUrl: string) => Promise<void> | void;
  /** Login status callback for web/desktop UIs. */
  onStatus?: (status: HermitKitLoginStatus) => Promise<void> | void;
  abortSignal?: AbortSignal;
}): Promise<HermitKitQrWaitResult> {
  let activeLogin = activeLogins.get(opts.sessionKey);

  if (!activeLogin) {
    logger.warn(`waitForHermitKitLogin: no active login sessionKey=${opts.sessionKey}`);
    return {
      connected: false,
      message: "当前没有进行中的登录，请先发起登录。",
    };
  }

  if (!isLoginFresh(activeLogin)) {
    logger.warn(`waitForHermitKitLogin: login QR expired sessionKey=${opts.sessionKey}`);
    activeLogins.delete(opts.sessionKey);
    return {
      connected: false,
      message: "二维码已过期，请重新生成。",
    };
  }

  const timeoutMs = Math.max(opts.timeoutMs ?? 480_000, 1000);
  const deadline = Date.now() + timeoutMs;
  let qrRefreshCount = 1;

  // Initialize the effective polling base URL; may be updated on IDC redirect.
  activeLogin.currentApiBaseUrl = normalizeApiBaseUrl(opts.apiBaseUrl);

  logger.info("Starting to poll QR code status...");

  while (Date.now() < deadline && !opts.abortSignal?.aborted) {
    try {
      const currentBaseUrl = activeLogin.currentApiBaseUrl ?? normalizeApiBaseUrl(opts.apiBaseUrl);
      const statusResponse = await pollQRStatus(currentBaseUrl, activeLogin.qrcode, activeLogin.pendingVerifyCode);
      logger.debug(`pollQRStatus: status=${statusResponse.status} hasBotToken=${Boolean(statusResponse.bot_token)} hasBotId=${Boolean(statusResponse.ilink_bot_id)}`);
      activeLogin.status = statusResponse.status;
      await opts.onStatus?.(statusResponse.status);

      switch (statusResponse.status) {
        case "wait":
          if (opts.verbose) {
            process.stdout.write(".");
          }
          break;
        case "scaned":
          // 若携带了配对码且服务端返回 scaned，说明验证码正确，清除暂存
          if (activeLogin.pendingVerifyCode) {
            logger.info("verify code accepted, resuming polling");
            activeLogin.pendingVerifyCode = undefined;
          }
          break;
        case "need_verifycode": {
          // 首次进入提示输入，再次进入（已有 pendingVerifyCode）说明上次输入错误
          const verifyPrompt = activeLogin.pendingVerifyCode
            ? "❌ 你输入的数字不匹配，请重新输入："
            : "输入 HermitKit 小程序显示的数字，以继续连接：";
          const code = opts.onVerifyCode
            ? await opts.onVerifyCode(verifyPrompt)
            : await readVerifyCodeFromStdin(verifyPrompt);
          activeLogin.pendingVerifyCode = code;
          // 立即进入下一次轮询，不等待 1s
          continue;
        }
        case "expired": {
          qrRefreshCount++;
          if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
            logger.warn(
              `waitForHermitKitLogin: QR expired ${MAX_QR_REFRESH_COUNT} times, giving up sessionKey=${opts.sessionKey}`,
            );
            activeLogins.delete(opts.sessionKey);
            return {
              connected: false,
              message: "二维码多次失效，连接流程已停止。请稍后再试。",
            };
          }

          const expiredRefreshResult = await refreshQRCode(
            activeLogin,
            opts.botType || DEFAULT_ILINK_BOT_TYPE,
            qrRefreshCount,
            opts.onQrCode,
          );
          if (!expiredRefreshResult.success) {
            activeLogins.delete(opts.sessionKey);
            return { connected: false, message: expiredRefreshResult.message };
          }
          break;
        }
        case "verify_code_blocked": {
          logger.warn(
            `waitForHermitKitLogin: verify code blocked, qrRefreshCount=${qrRefreshCount} sessionKey=${opts.sessionKey}`,
          );
          // 清除配对码暂存
          activeLogin.pendingVerifyCode = undefined;

          qrRefreshCount++;
          if (qrRefreshCount > MAX_QR_REFRESH_COUNT) {
            logger.warn(
              `waitForHermitKitLogin: verify_code_blocked and QR refresh limit reached, giving up sessionKey=${opts.sessionKey}`,
            );
            activeLogins.delete(opts.sessionKey);
            return {
              connected: false,
              message: "多次输入错误，连接流程已停止。请稍后再试。",
            };
          }

          const blockedRefreshResult = await refreshQRCode(
            activeLogin,
            opts.botType || DEFAULT_ILINK_BOT_TYPE,
            qrRefreshCount,
            opts.onQrCode,
          );
          if (!blockedRefreshResult.success) {
            activeLogins.delete(opts.sessionKey);
            return { connected: false, message: blockedRefreshResult.message };
          }
          break;
        }
        case "binded_redirect": {
          logger.info(`waitForHermitKitLogin: binded_redirect received, bot already bound sessionKey=${opts.sessionKey}`);
          activeLogins.delete(opts.sessionKey);
          return {
            connected: false,
            alreadyConnected: true,
            message: "已连接过此 Agent，无需重复连接。",
          };
        }
        case "scaned_but_redirect": {
          const redirectHost = statusResponse.redirect_host;
          if (redirectHost) {
            const newBaseUrl = normalizeApiBaseUrl(`https://${redirectHost}`);
            activeLogin.currentApiBaseUrl = newBaseUrl;
            logger.info(`waitForHermitKitLogin: IDC redirect, switching polling host to ${redirectHost}`);
          } else {
            logger.warn(`waitForHermitKitLogin: received scaned_but_redirect but redirect_host is missing, continuing with current host`);
          }
          break;
        }
        case "confirmed": {
          if (!statusResponse.ilink_bot_id) {
            activeLogins.delete(opts.sessionKey);
            logger.error("Login confirmed but ilink_bot_id missing from response");
            return {
              connected: false,
              message: "登录失败：服务器未返回 ilink_bot_id。",
            };
          }

          activeLogin.botToken = statusResponse.bot_token;
          activeLogins.delete(opts.sessionKey);

          logger.info(
            `✅ Login confirmed! ilink_bot_id=${statusResponse.ilink_bot_id} ilink_user_id=${redactToken(statusResponse.ilink_user_id)}`,
          );

          return {
            connected: true,
            botToken: statusResponse.bot_token,
            accountId: statusResponse.ilink_bot_id,
            baseUrl: statusResponse.baseurl ? normalizeApiBaseUrl(statusResponse.baseurl) : undefined,
            userId: statusResponse.ilink_user_id,
            message: "已将此 Agent 连接到 HermitKit 小程序。",
          };
        }
      }

    } catch (err) {
      logger.error(`Error polling QR status: ${String(err)}`);
      activeLogins.delete(opts.sessionKey);
      return {
        connected: false,
        message: `Login failed: ${String(err)}`,
      };
    }

    await waitForNextPoll(1000, opts.abortSignal);
  }

  if (opts.abortSignal?.aborted) {
    activeLogins.delete(opts.sessionKey);
    return { connected: false, message: "登录已取消。" };
  }

  logger.warn(
    `waitForHermitKitLogin: timed out waiting for QR scan sessionKey=${opts.sessionKey} timeoutMs=${timeoutMs}`,
  );
  activeLogins.delete(opts.sessionKey);
  return {
    connected: false,
    message: "登录超时，请重试。",
  };
}

function waitForNextPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
