import crypto from "node:crypto";

import {
  CDN_BASE_URL,
  DEFAULT_APP_BASE_URL,
  clearStaleAccountsForUserId,
  configureRuntimeDefaults,
  loadHermitKitAccount,
  normalizeAccountId,
  normalizeApiBaseUrl,
  registerHermitKitAccountId,
  resolveHermitKitAccount,
  saveHermitKitAccount,
} from "./auth/accounts.js";
import type { ResolvedHermitKitAccount } from "./auth/accounts.js";
import {
  DEFAULT_ILINK_BOT_TYPE,
  displayQRCode,
  startHermitKitLoginWithQr,
  waitForHermitKitLogin,
} from "./auth/login-qr.js";
import type { HermitKitQrStartResult, HermitKitQrWaitResult } from "./auth/login-qr.js";
import type { HermitKitLoginStatus } from "./auth/login-qr.js";
import {
  closeStreamConnections,
  getConfig,
  importHistoryMsgs,
  buildImportHistoryMsgsRequest,
  notifyStart,
  notifyStop,
  logout as logoutApi,
  sessionComplete,
  sendTyping as sendTypingApi,
} from "./api/api.js";
import type { ApiExchange, ApiRequestSpec } from "./api/api.js";
import { TypingStatus } from "./api/types.js";
import type { ImportHistoryMessage, MessageItem, HermitKitMessage } from "./api/types.js";
import { assertSessionActive } from "./api/session-guard.js";
import { downloadMediaFromItem } from "./media/media-download.js";
import { saveMediaBuffer } from "./media/local-store.js";
import type { SaveMediaFn } from "./media/local-store.js";
import { getMimeFromFilename } from "./media/mime.js";
import {
  extractTextBody,
  getContextToken,
  isMediaItem,
  restoreContextTokens,
  setContextToken,
} from "./messaging/inbound.js";
import { StreamingMarkdownFilter } from "./messaging/markdown-filter.js";
import { sendHermitKitMediaFile } from "./messaging/send-media.js";
import { sendMessageHermitKit, sendStreamSignalHermitKit } from "./messaging/send.js";
import { monitorHermitKitProvider } from "./monitor/monitor.js";
import { HeartbeatMonitor } from "./monitor/heartbeat.js";
import type { MonitorStatus } from "./monitor/monitor.js";
import { CONTROL_SESSION_ID, SessionBindingStore } from "./session/binding-store.js";
import { SessionControlHandler } from "./session/control.js";
import type { SessionProvider } from "./session/control.js";
import { SessionCompletionNotifier } from "./session/completion.js";
import { configureStateDir } from "./storage/state-dir.js";
import { getActiveStreamContext } from "./streaming/active-stream-context.js";
import type { StreamPipeline } from "./streaming/stream-pipeline.js";
import { HermitKitStreamSession } from "./streaming/session.js";
import { logger } from "./util/logger.js";

export type InboundMediaKind = "image" | "voice" | "file" | "video";

export interface InboundMedia {
  kind: InboundMediaKind;
  path: string;
  mimeType: string;
  fileName?: string;
  raw: MessageItem;
}

export interface InboundMessage {
  from: string;
  /** iLink session identifier; pass it back as `sessionId` when replying. */
  sessionId?: string;
  /** SDK/plugin local session id resolved from the inbound protocol session. */
  localSessionId?: string;
  text?: string;
  /** All successfully downloaded/decrypted attachments in protocol order. */
  media: InboundMedia[];
  /** Compatibility shortcut for the first media entry. */
  mediaPath?: string;
  /** Compatibility shortcut for the first media entry. */
  mediaType?: string;
  contextToken?: string;
  typingTicket?: string;
  raw: HermitKitMessage;
  ts?: number;
}

export interface HermitKitControlOutboundMessage {
  readonly to: string;
  readonly text: string;
  readonly sessionId: string;
  readonly contextToken?: string;
}

export interface HermitKitControlDebugResult {
  readonly handled: boolean;
  readonly outbound: readonly HermitKitControlOutboundMessage[];
}

export interface HermitKitClientOptions {
  token?: string;
  baseUrl?: string;
  /**
   * HermitKit AppSvr gateway for history imports, task notifications, logout and heartbeats.
   * Defaults to DEFAULT_APP_BASE_URL. Other APIs use `baseUrl`.
   */
  appBaseUrl?: string;
  cdnBaseUrl?: string;
  botAgent?: string;
  routeTag?: string | number;
  accountId?: string;
  /** Bound user's ilink user_id for heartbeats and logout; defaults to the saved QR account. */
  userId?: string;
  /** Process-wide SDK state directory. Defaults to HERMITKIT_STATE_DIR or ~/.hermitkit. */
  stateDir?: string;
  /** Optional inbound sender allowlist. Empty/undefined accepts every sender. */
  allowFrom?: string[];
  /** Download and decrypt inbound media before onMessage. Defaults to true. */
  downloadInboundMedia?: boolean;
  /** Framework-provided media persistence hook. Defaults to SDK local storage. */
  saveMedia?: SaveMediaFn;
  /** Apply the mini-program markdown compatibility filter to sendText. Defaults to true. */
  filterMarkdown?: boolean;
  /** Agent-owned local session operations for the cmd_session control channel. */
  sessionProvider?: SessionProvider;
}

export interface HermitKitClientListeners {
  onMessage?: (msg: InboundMessage) => Promise<void> | void;
  onStatus?: (status: MonitorStatus) => void;
  onError?: (err: unknown) => void;
}

export interface HermitKitSendOptions {
  contextToken?: string;
  /** Optional iLink session identifier sent as `msg.session_id`. */
  sessionId?: string;
  rootId?: bigint | string;
  clientId?: string;
  pieceRootId?: bigint;
}

export interface HermitKitCompleteTurnOptions {
  /** Enabled protocol session id, not the agent's local session id. */
  sessionId: string;
}

export interface HermitKitLoginWaitOptions {
  timeoutMs?: number;
  verbose?: boolean;
  onVerifyCode?: (prompt: string) => Promise<string>;
  onQrCode?: (qrcodeUrl: string) => Promise<void> | void;
  onStatus?: (status: HermitKitLoginStatus) => Promise<void> | void;
  abortSignal?: AbortSignal;
}

type StreamAttach = {
  clientId?: string;
  sessionId?: string;
  rootId?: bigint | string;
  pieceRootId?: bigint;
  pipeline?: StreamPipeline;
  streamBubble?: { clientId: string; pieceRootId: bigint; pipeline: StreamPipeline };
};

export class HermitKitClient {
  private _accountId: string;
  private _baseUrl: string;
  private readonly _appBaseUrl: string;
  private readonly _cdnBaseUrl: string;
  private _token?: string;
  private _userId?: string;
  private _running = false;
  private abortController: AbortController | null = null;
  private monitorPromise: Promise<void> | null = null;
  private loginInProgress = false;
  private readonly allowFrom?: string[];
  private readonly downloadInboundMedia: boolean;
  private readonly saveMedia: SaveMediaFn;
  private readonly filterMarkdown: boolean;
  private readonly sessionProvider?: SessionProvider;
  private sessionBindings: SessionBindingStore;
  private sessionControl: SessionControlHandler;
  private readonly lastKnownContextTokens = new Map<string, string>();
  private readonly activeStreams = new Set<HermitKitStreamSession>();
  private readonly sessionCompletions: SessionCompletionNotifier;
  private readonly heartbeat = new HeartbeatMonitor();

  constructor(options: HermitKitClientOptions = {}) {
    if (options.stateDir) configureStateDir(options.stateDir);

    const account = resolveHermitKitAccount({
      accountId: options.accountId,
      baseUrl: options.baseUrl,
      cdnBaseUrl: options.cdnBaseUrl,
    });
    this._accountId = account.accountId;
    this._baseUrl = normalizeApiBaseUrl(options.baseUrl?.trim() || account.baseUrl);
    this._appBaseUrl = normalizeApiBaseUrl(options.appBaseUrl?.trim() || DEFAULT_APP_BASE_URL);
    this._cdnBaseUrl = options.cdnBaseUrl?.trim() || account.cdnBaseUrl || CDN_BASE_URL;
    this._token = options.token?.trim() || account.token;
    this._userId = options.userId?.trim() || undefined;
    this.allowFrom = options.allowFrom?.map((value) => value.trim()).filter(Boolean);
    this.downloadInboundMedia = options.downloadInboundMedia !== false;
    this.saveMedia = options.saveMedia ?? saveMediaBuffer;
    this.filterMarkdown = options.filterMarkdown !== false;
    this.sessionProvider = options.sessionProvider;
    this.sessionBindings = new SessionBindingStore(this._accountId);
    this.sessionCompletions = new SessionCompletionNotifier(async (sessionId, abortSignal) => {
      this.assertReady();
      if (!this.sessionBindings.getLocalSessionId(sessionId)) throw new Error("sessionId is not bound or is disabled");
      return sessionComplete({
        baseUrl: this._appBaseUrl,
        token: this._token,
        body: { session_id: sessionId },
        abortSignal,
      });
    });
    this.sessionControl = this.createSessionControlHandler();

    configureRuntimeDefaults({
      ...(options.botAgent ? { botAgent: options.botAgent } : {}),
      ...(options.routeTag !== undefined ? { routeTag: options.routeTag } : {}),
    });
    restoreContextTokens(this._accountId);
  }

  get accountId(): string {
    return this._accountId;
  }

  get baseUrl(): string {
    return this._baseUrl;
  }

  get appBaseUrl(): string {
    return this._appBaseUrl;
  }

  get cdnBaseUrl(): string {
    return this._cdnBaseUrl;
  }

  get configured(): boolean {
    return Boolean(this._token);
  }

  get token(): string | undefined {
    return this._token;
  }

  get account(): ResolvedHermitKitAccount {
    return {
      ...resolveHermitKitAccount({
        accountId: this._accountId,
        baseUrl: this._baseUrl,
        cdnBaseUrl: this._cdnBaseUrl,
      }),
      token: this._token,
      configured: Boolean(this._token),
      baseUrl: this._baseUrl,
      cdnBaseUrl: this._cdnBaseUrl,
    };
  }

  get running(): boolean {
    return this._running;
  }

  /** Bound user's last heartbeat timestamp returned by AppSvr, in milliseconds. */
  get lastSyncHeartbeatAt(): number | undefined {
    return this.heartbeat.lastSyncHeartbeatAt;
  }

  async login(opts?: HermitKitLoginWaitOptions & { source?: string }): Promise<void> {
    if (this.loginInProgress) throw new Error("login already in progress");
    this.loginInProgress = true;
    try {
      const start = await this.loginWithQrStart({
        force: true,
        verbose: opts?.verbose,
        multisession: true,
        source: opts?.source,
      });
      if (!start.qrcodeUrl) throw new Error(start.message);
      await displayQRCode(start.qrcodeUrl);
      const wait = await this.loginWithQrWait(start.sessionKey, {
        timeoutMs: opts?.timeoutMs,
        verbose: opts?.verbose,
        onVerifyCode: opts?.onVerifyCode,
        onQrCode: opts?.onQrCode,
        onStatus: opts?.onStatus,
        abortSignal: opts?.abortSignal,
      });
      if (!wait.connected && !wait.alreadyConnected) throw new Error(wait.message);
    } finally {
      this.loginInProgress = false;
    }
  }

  loginWithQrStart(opts?: {
    force?: boolean;
    verbose?: boolean;
    /** Add multisession=1 to the URL returned for the mini-program QR code. */
    multisession?: boolean;
    /** Agent name appended as source to the mini-program QR URL, for example "dsh". */
    source?: string;
  }): Promise<HermitKitQrStartResult> {
    return startHermitKitLoginWithQr({
      accountId: this._accountId === "default" ? undefined : this._accountId,
      apiBaseUrl: this._baseUrl,
      botType: DEFAULT_ILINK_BOT_TYPE,
      force: opts?.force,
      verbose: opts?.verbose,
      multisession: opts?.multisession,
      source: opts?.source,
    });
  }

  async loginWithQrWait(
    sessionOrParams: string | ({ sessionKey: string } & HermitKitLoginWaitOptions),
    opts?: HermitKitLoginWaitOptions,
  ): Promise<HermitKitQrWaitResult> {
    const sessionKey = typeof sessionOrParams === "string"
      ? sessionOrParams
      : sessionOrParams.sessionKey;
    const timeoutMs = typeof sessionOrParams === "string"
      ? opts?.timeoutMs
      : sessionOrParams.timeoutMs;
    const verbose = typeof sessionOrParams === "string"
      ? opts?.verbose
      : sessionOrParams.verbose;
    const callbacks = typeof sessionOrParams === "string" ? opts : sessionOrParams;
    const wait = await waitForHermitKitLogin({
      sessionKey,
      apiBaseUrl: this._baseUrl,
      timeoutMs: timeoutMs ?? 480_000,
      verbose,
      botType: DEFAULT_ILINK_BOT_TYPE,
      onVerifyCode: callbacks?.onVerifyCode,
      onQrCode: callbacks?.onQrCode,
      onStatus: callbacks?.onStatus,
      abortSignal: callbacks?.abortSignal,
    });
    this.applyLoginResult(wait);
    return wait;
  }

  private applyLoginResult(wait: HermitKitQrWaitResult): void {
    if (!wait.connected) return;
    if (!wait.botToken || !wait.accountId) {
      throw new Error("login succeeded but bot token or account id is missing");
    }
    const normalizedId = normalizeAccountId(wait.accountId);
    saveHermitKitAccount(normalizedId, {
      token: wait.botToken,
      baseUrl: wait.baseUrl,
      userId: wait.userId,
    });
    registerHermitKitAccountId(normalizedId);
    if (wait.userId) clearStaleAccountsForUserId(normalizedId, wait.userId);

    this.sessionCompletions.clear();
    this.heartbeat.stop();
    this._accountId = normalizedId;
    this._token = wait.botToken;
    this._userId = wait.userId?.trim() || loadHermitKitAccount(normalizedId)?.userId?.trim() || undefined;
    if (wait.baseUrl?.trim()) this._baseUrl = wait.baseUrl.trim();
    this.sessionBindings = new SessionBindingStore(this._accountId);
    this.sessionControl = this.createSessionControlHandler();
    restoreContextTokens(normalizedId);
    if (this._running && this.abortController && !this.abortController.signal.aborted) {
      this.startHeartbeat(this.abortController.signal);
    }
    logger.info(`login: saved account data accountId=${normalizedId}`);
  }

  /** Enable a local agent session and return its protocol session id. */
  async enableSessionId(localSessionId: string): Promise<string> {
    return this.sessionBindings.enable(localSessionId);
  }

  /** Disable a local agent session while retaining its protocol session id. */
  async disableSessionId(localSessionId: string): Promise<void> {
    this.sessionCompletions.cancel(this.sessionBindings.getSessionId(localSessionId));
    this.sessionBindings.disable(localSessionId);
  }

  /** Return the enabled protocol session id for a local agent session. */
  getSessionId(localSessionId: string): string {
    return this.sessionBindings.getSessionId(localSessionId);
  }

  /** Return the enabled local agent session for a protocol session id. */
  getLocalSessionId(sessionId: string): string | undefined {
    return this.sessionBindings.getLocalSessionId(sessionId);
  }

  /**
   * Upload one batch of history for a protocol session via
   * importHistoryMsgs, automatically applying gzip then Base64 to the message array.
   * Returns the AppSvr errcode (0 = stored or already
   * existed); transport failures throw. Callers split batches themselves, e.g.
   * with `splitHistoryBatches`. `onExchange` receives the redacted HTTP
   * request/response for diagnostics.
   */
  async importHistoryMsgs(
    sessionId: string,
    messages: ImportHistoryMessage[],
    options?: { onExchange?: (exchange: ApiExchange) => void },
  ): Promise<number> {
    this.assertReady();
    return importHistoryMsgs({
      baseUrl: this._appBaseUrl,
      token: this._token,
      body: { session_id: sessionId, messages },
      ...(options?.onExchange ? { onExchange: options.onExchange } : {}),
    });
  }

  /**
   * Build (without sending) the importHistoryMsgs request for one batch,
   * with the real bot token, for manual replay.
   */
  buildImportHistoryRequest(sessionId: string, messages: ImportHistoryMessage[]): ApiRequestSpec {
    this.assertReady();
    return buildImportHistoryMsgsRequest({
      baseUrl: this._appBaseUrl,
      token: this._token,
      body: { session_id: sessionId, messages },
    });
  }

  async sendText(
    to: string,
    text: string,
    opts?: HermitKitSendOptions,
  ): Promise<{ messageId: string }> {
    this.assertReady();
    const contextToken = this.resolveContextToken(to, opts?.contextToken);
    const filtered = this.filterMarkdown
      ? (() => {
          const filter = new StreamingMarkdownFilter();
          return filter.feed(text ?? "") + filter.flush();
        })()
      : text;
    if (!filtered) throw new Error("cannot send an empty text message");

    const attach = this.resolveStreamAttach(to, opts);
    if (attach.streamBubble) {
      const { clientId, pieceRootId, pipeline } = attach.streamBubble;
      pipeline.push({
        kind: "result",
        client_id: clientId,
        root_id: pieceRootId,
        phase: "start",
        delta: filtered,
      });
      pipeline.push({
        kind: "result",
        client_id: clientId,
        root_id: pieceRootId,
        phase: "end",
        full: filtered,
      });
      await pipeline.drain();
    }

    return sendMessageHermitKit({
      to,
      text: filtered,
      opts: { baseUrl: this._baseUrl, token: this._token, contextToken },
      clientId: attach.clientId,
      sessionId: attach.sessionId,
      rootId: attach.rootId,
      caller: "hermitkit-client:sendText",
    });
  }

  /**
   * Feed a control command into the normal handler and capture its outbound
   * response before it reaches iLink. This is intended for plugin diagnostics.
   */
  async debugControlMessage(params: {
    from: string;
    text: string;
    contextToken?: string;
    /**
     * Also wait for background work this command started (sync_msgs uploads)
     * so their later responses, such as `finish`, are captured too.
     */
    waitForBackground?: boolean;
  }): Promise<HermitKitControlDebugResult> {
    const from = params.from.trim();
    if (!from) throw new Error("control message sender cannot be empty");
    const text = params.text.trim();
    if (!text) throw new Error("control message cannot be empty");
    if (text.length > 64 * 1024) throw new Error("control message cannot exceed 64 KiB");

    const outbound: HermitKitControlOutboundMessage[] = [];
    const before = this.sessionControl.pendingSyncTasks();
    const handled = await this.sessionControl.handle(
      {
        from,
        text,
        ...(params.contextToken?.trim() ? { contextToken: params.contextToken.trim() } : {}),
      },
      async ({ to, text: responseText, contextToken }) => {
        outbound.push({
          to,
          text: responseText,
          sessionId: CONTROL_SESSION_ID,
          ...(contextToken ? { contextToken } : {}),
        });
      },
    );
    if (params.waitForBackground) {
      const started = [...this.sessionControl.pendingSyncTasks()].filter((task) => !before.has(task));
      await Promise.allSettled(started);
    }
    return { handled, outbound };
  }

  async sendMedia(
    to: string,
    filePath: string,
    opts?: HermitKitSendOptions & { text?: string },
  ): Promise<{ messageId: string }> {
    this.assertReady();
    const contextToken = this.resolveContextToken(to, opts?.contextToken);
    const attach = this.resolveStreamAttach(to, opts);
    return sendHermitKitMediaFile({
      filePath,
      to,
      text: opts?.text ?? "",
      opts: { baseUrl: this._baseUrl, token: this._token, contextToken },
      cdnBaseUrl: this._cdnBaseUrl,
      sessionId: attach.sessionId,
      rootId: attach.rootId,
      pipeline: attach.pipeline,
      pieceRootId: attach.pieceRootId,
    });
  }

  sendImage(to: string, filePath: string, opts?: HermitKitSendOptions & { text?: string }) {
    return this.sendMedia(to, filePath, opts);
  }

  sendVideo(to: string, filePath: string, opts?: HermitKitSendOptions & { text?: string }) {
    return this.sendMedia(to, filePath, opts);
  }

  sendFile(to: string, filePath: string, opts?: HermitKitSendOptions & { text?: string }) {
    return this.sendMedia(to, filePath, opts);
  }

  async sendTyping(to: string, status: "typing" | "cancel", ticket?: string): Promise<void> {
    this.assertReady();
    let effectiveTicket = ticket;
    if (!effectiveTicket) {
      const config = await getConfig({
        baseUrl: this._baseUrl,
        token: this._token,
        ilinkUserId: to,
        contextToken: this.resolveContextToken(to),
      });
      effectiveTicket = config.typing_ticket;
    }
    if (!effectiveTicket) throw new Error(`typing ticket unavailable for ${to}`);
    await sendTypingApi({
      baseUrl: this._baseUrl,
      token: this._token,
      body: {
        ilink_user_id: to,
        typing_ticket: effectiveTicket,
        status: status === "typing" ? TypingStatus.TYPING : TypingStatus.CANCEL,
      },
    });
  }

  async sendStreamSignal(params: {
    to: string;
    streamItem: import("./api/types.js").StreamItem;
    contextToken?: string;
    clientId?: string;
    messageId?: bigint;
    rootId?: bigint | string;
    sessionId?: string;
  }): Promise<{ messageId: string }> {
    this.assertReady();
    return sendStreamSignalHermitKit({
      to: params.to,
      streamItem: params.streamItem,
      clientId: params.clientId,
      messageId: params.messageId,
      rootId: params.rootId,
      sessionId: params.sessionId,
      opts: {
        baseUrl: this._baseUrl,
        token: this._token,
        contextToken: this.resolveContextToken(params.to, params.contextToken),
      },
    });
  }

  /**
   * Report that one agent turn and all of its outbound replies are complete.
   * Call once after awaiting every stream.end(), text/media send or fallback;
   * do not call for cancelled turns or replies that could not be delivered.
   * The plugin must discard callbacks from an old binding before calling this.
   * Session completion is reported immediately in the background.
   * The server checks user presence; this never waits for HTTP.
   */
  completeTurn(to: string, opts: HermitKitCompleteTurnOptions): void {
    this.assertReady();
    if (!to.trim()) throw new Error("to must not be empty");
    const sessionId = opts.sessionId.trim();
    if (!sessionId || sessionId === CONTROL_SESSION_ID) {
      throw new Error("sessionId must be a non-control protocol session id");
    }
    if (!this.sessionBindings.getLocalSessionId(sessionId)) {
      throw new Error("sessionId is not bound or is disabled");
    }
    this.sessionCompletions.complete(sessionId);
  }

  async createStream(
    to: string,
    opts?: {
      contextToken?: string;
      sessionId?: string;
      contextClearDelayMs?: number;
      /** See `HermitKitStreamSessionOptions.persist`. Defaults to `auto`. */
      persist?: "auto" | "manual";
      /**
       * Recommended for agent integrations: set true for SDK text buffering and
       * multi-piece sends. Defaults to false; must be enabled explicitly.
       * Normal updates enqueue; node completion and end() still await delivery.
       */
      buffered?: boolean;
    },
  ): Promise<HermitKitStreamSession> {
    this.assertReady();
    const sessionId = opts?.sessionId;
    const session = new HermitKitStreamSession({
      baseUrl: this._baseUrl,
      token: this._token,
      accountId: this._accountId,
      contextToken: this.resolveContextToken(to, opts?.contextToken),
      sessionId,
      contextClearDelayMs: opts?.contextClearDelayMs,
      ...(opts?.persist ? { persist: opts.persist } : {}),
      buffered: opts?.buffered,
      onClosed: (closed) => this.activeStreams.delete(closed),
    }, to);
    this.activeStreams.add(session);
    try {
      await session.start();
    } catch (err) {
      this.activeStreams.delete(session);
      throw err;
    }
    return session;
  }

  setContextToken(to: string, token: string): void {
    setContextToken(this._accountId, to, token);
    this.lastKnownContextTokens.set(this.accountIdKey(to), token);
  }

  getContextToken(to: string): string | undefined {
    return getContextToken(this._accountId, to);
  }

  /** Start long polling in the background. Resolves when polling has started. */
  async start(listeners: HermitKitClientListeners = {}): Promise<void> {
    if (this._running) return;
    this.assertReady();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this._running = true;
    this.startHeartbeat(signal);
    listeners.onStatus?.({ accountId: this._accountId, running: true, lastEventAt: Date.now() });

    try {
      const resp = await notifyStart({ baseUrl: this._baseUrl, token: this._token, abortSignal: signal });
      if (resp.ret !== undefined && resp.ret !== 0) {
        logger.warn(`notifyStart: ret=${resp.ret} errmsg=${resp.errmsg ?? ""}`);
      }
    } catch (err) {
      if (!signal.aborted) logger.warn(`notifyStart failed during startup (ignored): ${String(err)}`);
    }

    if (signal.aborted) return;
    const monitorPromise = monitorHermitKitProvider({
      baseUrl: this._baseUrl,
      cdnBaseUrl: this._cdnBaseUrl,
      token: this._token,
      accountId: this._accountId,
      allowFrom: this.allowFrom,
      abortSignal: signal,
      onStatus: listeners.onStatus,
      onMessage: async (msg, deps) => {
        if (signal.aborted) return;
        const from = msg.from_user_id ?? "";
        if (msg.context_token) this.setContextToken(from, msg.context_token);

        if (msg.session_id === CONTROL_SESSION_ID) {
          await this.sessionControl.handle({
            from,
            text: extractTextBody(msg.item_list),
            contextToken: msg.context_token,
          });
          return;
        }

        const localSessionId = msg.session_id
          ? this.sessionBindings.getLocalSessionId(msg.session_id)
          : undefined;
        if (msg.session_id && !localSessionId) {
          const state = this.sessionBindings.hasSessionId(msg.session_id) ? "disabled" : "unknown";
          logger.debug(`drop inbound message for ${state} sessionId=${msg.session_id} from=${from}`);
          return;
        }

        const media = this.downloadInboundMedia
          ? await this.downloadMedia(msg)
          : [];
        const firstMedia = media[0];
        await listeners.onMessage?.({
          from,
          sessionId: msg.session_id,
          ...(localSessionId ? { localSessionId } : {}),
          text: extractTextBody(msg.item_list) || undefined,
          media,
          mediaPath: firstMedia?.path,
          mediaType: firstMedia?.mimeType,
          contextToken: msg.context_token,
          typingTicket: deps.typingTicket,
          raw: msg,
          ts: msg.create_time_ms,
        });
      },
      runtime: {
        log: (message) => logger.info(message),
        error: (message) => logger.error(message),
      },
    });

    this.monitorPromise = monitorPromise;
    void monitorPromise
      .catch((err) => {
        if (!signal.aborted) {
          listeners.onError?.(err);
          logger.error(`monitor error: ${String(err)}`);
        }
      })
      .finally(() => {
        if (this.monitorPromise !== monitorPromise) return;
        this.heartbeat.stop();
        this._running = false;
        listeners.onStatus?.({ accountId: this._accountId, running: false });
      });
  }

  /** Wait for the current monitor loop to finish. */
  async waitUntilStopped(): Promise<void> {
    await this.monitorPromise;
  }

  /**
   * Explicitly mark this bot as logged out, then stop this client. Failures leave it running.
   * SDK credentials and session mappings are retained; the plugin clears its own binding on success.
   * Normal shutdown and restart should use stop() instead.
   */
  async logout(userId?: string): Promise<void> {
    this.assertReady();
    const userid = (userId ?? this._userId ?? loadHermitKitAccount(this._accountId)?.userId)?.trim();
    if (!userid) throw new Error("logout: userid is required");
    const code = await logoutApi({ baseUrl: this._appBaseUrl, token: this._token, body: { userid } });
    if (code !== 0) throw new Error(`logout failed: errcode=${code}`);
    await this.stop();
  }

  /** Stop local activity without marking the bot as logged out. */
  async stop(): Promise<void> {
    this.sessionCompletions.clear();
    this.heartbeat.stop();
    const hadMonitor = this.monitorPromise !== null;
    this.abortController?.abort();
    try {
      await this.monitorPromise;
    } catch {
      // Abort is an expected shutdown path.
    }
    this._running = false;
    this.abortController = null;
    this.monitorPromise = null;
    // Let background sync_msgs uploads reply `finish` while the token is still usable.
    await this.sessionControl.waitForSyncs();
    for (const stream of [...this.activeStreams]) {
      await stream.abort("hermitkit client stopped");
    }
    this.activeStreams.clear();
    closeStreamConnections({ baseUrl: this._baseUrl, accountId: this._accountId });

    if (hadMonitor && this._token) {
      try {
        const resp = await notifyStop({ baseUrl: this._baseUrl, token: this._token });
        if (resp.ret !== undefined && resp.ret !== 0) {
          logger.warn(`notifyStop: ret=${resp.ret} errmsg=${resp.errmsg ?? ""}`);
        }
      } catch (err) {
        logger.warn(`notifyStop failed during shutdown (ignored): ${String(err)}`);
      }
    }
  }

  private startHeartbeat(abortSignal: AbortSignal): void {
    this.heartbeat.start({
      baseUrl: this._appBaseUrl, token: this._token,
      userId: this._userId ?? loadHermitKitAccount(this._accountId)?.userId,
      abortSignal,
    });
  }

  private assertReady(): void {
    assertSessionActive(this._accountId);
    if (!this._token) {
      throw new Error("hermitkit client not configured: call login() or pass token to createHermitKitClient()");
    }
  }

  private createSessionControlHandler(): SessionControlHandler {
    return new SessionControlHandler(
      this.sessionBindings,
      this.sessionProvider,
      async ({ to, text, contextToken }) => {
        await this.sendControlResponse(to, text, contextToken);
      },
      async (sessionId, messages) => this.importHistoryMsgs(sessionId, messages),
    );
  }

  private async sendControlResponse(to: string, text: string, contextToken?: string): Promise<void> {
    this.assertReady();
    await sendMessageHermitKit({
      to,
      text,
      opts: {
        baseUrl: this._baseUrl,
        token: this._token,
        contextToken: contextToken ?? this.resolveContextToken(to),
      },
      sessionId: CONTROL_SESSION_ID,
      caller: "hermitkit-client:session-control",
    });
  }

  private resolveContextToken(to: string, explicit?: string): string | undefined {
    if (explicit) return explicit;
    return getContextToken(this._accountId, to)
      ?? this.lastKnownContextTokens.get(this.accountIdKey(to));
  }

  private accountIdKey(to: string): string {
    return `${this._accountId}:${to}`;
  }

  private resolveStreamAttach(to: string, opts?: HermitKitSendOptions): StreamAttach {
    if (opts?.rootId !== undefined) {
      return {
        clientId: opts.clientId,
        sessionId: opts.sessionId,
        rootId: opts.rootId,
        pieceRootId: opts.pieceRootId,
      };
    }
    const streamCtx = getActiveStreamContext(this._accountId, to, opts?.sessionId);
    if (!streamCtx) {
      return {
        clientId: opts?.clientId,
        sessionId: opts?.sessionId,
        pieceRootId: opts?.pieceRootId,
      };
    }
    const clientId = opts?.clientId ?? crypto.randomUUID();
    return {
      clientId,
      sessionId: opts?.sessionId ?? streamCtx.sessionId,
      rootId: streamCtx.rootId,
      pieceRootId: streamCtx.rootId,
      pipeline: streamCtx.pipeline,
      streamBubble: { clientId, pieceRootId: streamCtx.rootId, pipeline: streamCtx.pipeline },
    };
  }

  private async downloadMedia(msg: HermitKitMessage): Promise<InboundMedia[]> {
    const media: InboundMedia[] = [];
    for (const item of msg.item_list ?? []) {
      if (!isMediaItem(item)) continue;
      const downloaded = await downloadMediaFromItem(item, {
        cdnBaseUrl: this._cdnBaseUrl,
        saveMedia: this.saveMedia,
        log: (message) => logger.info(message),
        errLog: (message) => logger.error(message),
        label: `inbound:${msg.message_id?.toString() ?? "unknown"}`,
      });
      if (downloaded.decryptedPicPath) {
        media.push({ kind: "image", path: downloaded.decryptedPicPath, mimeType: "image/*", raw: item });
      } else if (downloaded.decryptedVideoPath) {
        media.push({ kind: "video", path: downloaded.decryptedVideoPath, mimeType: "video/mp4", raw: item });
      } else if (downloaded.decryptedFilePath) {
        const fileName = item.file_item?.file_name;
        media.push({
          kind: "file",
          path: downloaded.decryptedFilePath,
          mimeType: downloaded.fileMediaType ?? getMimeFromFilename(fileName ?? "file.bin"),
          fileName,
          raw: item,
        });
      } else if (downloaded.decryptedVoicePath) {
        media.push({
          kind: "voice",
          path: downloaded.decryptedVoicePath,
          mimeType: downloaded.voiceMediaType ?? "audio/silk",
          raw: item,
        });
      }
    }
    return media;
  }
}

export function createHermitKitClient(options?: HermitKitClientOptions): HermitKitClient {
  return new HermitKitClient(options);
}
