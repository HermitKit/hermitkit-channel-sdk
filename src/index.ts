/**
 * @hermitkit/hermitkit-channel-sdk
 *
 * HermitKit mini-program (iLink) bot SDK — protocol layer for building agent
 * framework channel plugins. Zero agent-framework dependencies.
 *
 * Public surface:
 *  - accounts / auth: QR login, credential & device-id persistence
 *  - api:            HTTP + WebSocket protocol calls (getUpdates, sendMessage, stream RPCs)
 *  - cdn / media:    CDN encrypted upload/download, voice transcode, MIME
 *  - messaging:      outbound send helpers (text / image / video / file), markdown filter
 *  - streaming:      uplink stream pieces, pipelines and high-level stream sessions
 *  - monitor:        long-poll loop with cursor persistence, backoff and session guard
 *  - storage / util: state dir, sync-buf, logger, redact, BigInt JSON, id gen
 */

// ---------------------------------------------------------------------------
// accounts & auth
// ---------------------------------------------------------------------------
export {
  DEFAULT_BASE_URL,
  DEFAULT_APP_BASE_URL,
  CDN_BASE_URL,
  normalizeAccountId,
  listIndexedHermitKitAccountIds,
  registerHermitKitAccountId,
  unregisterHermitKitAccountId,
  clearStaleAccountsForUserId,
  loadHermitKitAccount,
  saveHermitKitAccount,
  clearHermitKitAccount,
  getOrCreateDeviceId,
  configureRuntimeDefaults,
  loadConfigRouteTag,
  loadConfigBotAgent,
  listHermitKitAccountIds,
  resolveHermitKitAccount,
} from "./auth/accounts.js";
export type {
  HermitKitAccountData,
  HermitKitRuntimeConfig,
  HermitKitClientAccountOptions,
  ResolvedHermitKitAccount,
} from "./auth/accounts.js";

export {
  DEFAULT_ILINK_BOT_TYPE,
  startHermitKitLoginWithQr,
  waitForHermitKitLogin,
  displayQRCode,
} from "./auth/login-qr.js";
export type {
  HermitKitQrStartResult,
  HermitKitQrWaitResult,
  HermitKitLoginStatus,
} from "./auth/login-qr.js";

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------
export {
  apiGetFetch,
  apiPostFetch,
  getUpdates,
  getUploadUrl,
  sendMessage,
  getConfig,
  sendTyping,
  notifyStop,
  notifyStart,
  genMessageIdWithCliId,
  importHistoryMsgs,
  buildImportHistoryMsgsRequest,
  ImportHistoryErrcode,
  sessionComplete,
  logout,
  beat,
  getLastBeat,
  ApiNetworkError,
  initStream,
  syncStream,
  closeStreamConnections,
  sanitizeBotAgent,
  buildBaseInfo,
} from "./api/api.js";
export type { ApiExchange, ApiRequestSpec, HermitKitApiOptions } from "./api/api.js";

export {
  UploadMediaType,
  MessageType,
  MessageItemType,
  StreamType,
  StreamAction,
  MessageState,
  TypingStatus,
  AbortType,
} from "./api/types.js";
export type {
  BaseInfo,
  GetUpdatesReq,
  GetUpdatesResp,
  GetUploadUrlReq,
  GetUploadUrlResp,
  SendMessageReq,
  SendMessageResp,
  SendTypingReq,
  SendTypingResp,
  GetConfigResp,
  GenMessageIdWithCliIdReq,
  GenMessageIdWithCliIdResp,
  NotifyStopReq,
  NotifyStopResp,
  NotifyStartReq,
  NotifyStartResp,
  ImportHistoryMessage,
  ImportHistoryMsgsReq,
  ImportHistoryMsgsResp,
  SessionCompleteReq,
  SessionCompleteResp,
  LogoutReq,
  LogoutResp,
  BeatResp,
  GetLastBeatReq,
  GetLastBeatResp,
  HermitKitMessage,
  MessageItem,
  TextItem,
  ImageItem,
  VoiceItem,
  FileItem,
  VideoItem,
  RefMessage,
  StreamItem,
  ThinkingItem,
  ToolCallStartItem,
  ToolCallResultItem,
  CDNMedia,
  InitStreamReq,
  InitStreamResp,
  PieceItem,
  SyncStreamReq,
  SyncStreamResp,
  AbortInfo,
} from "./api/types.js";

export { HermitKitConfigManager } from "./api/config-cache.js";
export type { CachedConfig } from "./api/config-cache.js";
export {
  SESSION_EXPIRED_ERRCODE,
  pauseSession,
  isSessionPaused,
  getRemainingPauseMs,
  assertSessionActive,
} from "./api/session-guard.js";

// ---------------------------------------------------------------------------
// cdn & media
// ---------------------------------------------------------------------------
export { encryptAesEcb, decryptAesEcb, aesEcbPaddedSize } from "./cdn/aes-ecb.js";
export { uploadBufferToCdn } from "./cdn/cdn-upload.js";
export {
  buildCdnDownloadUrl,
  buildCdnUploadUrl,
  ENABLE_CDN_URL_FALLBACK,
} from "./cdn/cdn-url.js";
export {
  uploadFileToHermitKit,
  uploadVideoToHermitKit,
  uploadFileAttachmentToHermitKit,
  downloadRemoteImageToTemp,
} from "./cdn/upload.js";
export type { UploadedFileInfo } from "./cdn/upload.js";
export {
  downloadAndDecryptBuffer,
  downloadPlainCdnBuffer,
} from "./cdn/pic-decrypt.js";
export { getMimeFromFilename, getExtensionFromMime, getExtensionFromContentTypeOrUrl } from "./media/mime.js";
export { silkToWav } from "./media/silk-transcode.js";
export { downloadMediaFromItem } from "./media/media-download.js";
export { saveMediaBuffer, DEFAULT_MEDIA_MAX_BYTES } from "./media/local-store.js";
export type { SaveMediaFn } from "./media/local-store.js";

// ---------------------------------------------------------------------------
// messaging (outbound helpers)
// ---------------------------------------------------------------------------
export {
  sendMessageHermitKit,
  sendStreamSignalHermitKit,
  sendImageMessageHermitKit,
  sendVideoMessageHermitKit,
  sendFileMessageHermitKit,
} from "./messaging/send.js";
export { sendHermitKitMediaFile } from "./messaging/send-media.js";
export { StreamingMarkdownFilter } from "./messaging/markdown-filter.js";
export {
  setContextToken,
  getContextToken,
  restoreContextTokens,
  clearContextTokensForAccount,
  findAccountIdsByContextToken,
  extractTextBody,
  isMediaItem,
} from "./messaging/inbound.js";
export type { HermitKitInboundMediaOpts } from "./messaging/inbound.js";

// ---------------------------------------------------------------------------
// streaming (uplink)
// ---------------------------------------------------------------------------
export { HermitKitStreamSender } from "./streaming/stream.js";
export type { StreamSenderOptions } from "./streaming/stream.js";
export { HermitKitStreamSession } from "./streaming/session.js";
export type { HermitKitStreamSessionOptions } from "./streaming/session.js";
export { encodeStreamPiece, parseToolCallIdFromItemId } from "./streaming/stream-piece.js";
export type { StreamPiece, PieceBase, LifecyclePhase } from "./streaming/stream-piece.js";
export { StreamPipeline, pieceToItem } from "./streaming/stream-pipeline.js";
export type { StreamPipelineDeps, SendItemFn } from "./streaming/stream-pipeline.js";
export {
  setActiveStreamContext,
  getActiveStreamContext,
  clearActiveStreamContext,
  getActiveStreamRoot,
} from "./streaming/active-stream-context.js";
export type { ActiveStreamContext } from "./streaming/active-stream-context.js";

// ---------------------------------------------------------------------------
// monitor (long-poll)
// ---------------------------------------------------------------------------
export { monitorHermitKitProvider } from "./monitor/monitor.js";
export type { MonitorHermitKitOpts, MonitorStatus } from "./monitor/monitor.js";

// ---------------------------------------------------------------------------
// high-level client facade
// ---------------------------------------------------------------------------
export { HermitKitClient, createHermitKitClient } from "./client.js";
export type {
  HermitKitClientOptions,
  HermitKitClientListeners,
  HermitKitSendOptions,
  HermitKitCompleteTurnOptions,
  HermitKitLoginWaitOptions,
  InboundMessage,
  InboundMedia,
  InboundMediaKind,
  HermitKitControlOutboundMessage,
  HermitKitControlDebugResult,
} from "./client.js";

// ---------------------------------------------------------------------------
// multi-session control
// ---------------------------------------------------------------------------
export {
  CONTROL_SESSION_ID,
  SessionAccess,
  SessionControlAction,
  SessionControlRet,
  SyncMsgsStatus,
  SyncMsgsResult,
  HISTORY_UPLOAD_BATCH_SIZE,
  HISTORY_UPLOAD_BATCH_BYTES,
  splitHistoryBatches,
} from "./session/control.js";
export type {
  SessionInfo,
  ModelInfo,
  AgentModelInfo,
  CreateSessionOptions,
  SetModelOptions,
  SessionProvider,
  HistoryUploader,
  WorkspaceInfo,
  SessionControlMessage,
  SessionControlResponseMessage,
} from "./session/control.js";

// ---------------------------------------------------------------------------
// storage & util
// ---------------------------------------------------------------------------
export { configureStateDir, resolveStateDir } from "./storage/state-dir.js";
export {
  getSyncBufFilePath,
  loadGetUpdatesBuf,
  saveGetUpdatesBuf,
} from "./storage/sync-buf.js";
export { stringifyWithBigInt } from "./util/json.js";
export { generateId, tempFileName } from "./util/random.js";
export { truncate, redactToken, redactBody, redactUrl } from "./util/redact.js";
export { logger, setLogLevel } from "./util/logger.js";
export type { Logger } from "./util/logger.js";
