/**
 * iLink protocol types for updates, messages, sending and streaming.
 * API uses JSON over HTTP; bytes fields are base64 strings in JSON.
 */

/** Common request metadata attached to every CGI request. */
export interface BaseInfo {
  channel_version?: string;
  /**
   * Self-declared identity of the upstream bot/app, analogous to HTTP
   * `User-Agent`. Supplied by the SDK client/config; defaults to `"HermitKit"`
   * when unset.
   *
   * Format: UA-style `Name/Version` tokens, optionally followed by
   * `(comment)`, multiple tokens space-separated. ASCII only, total
   * length <= 256 bytes after sanitization.
   *
   * For observability only (logging, monitoring aggregation); not used
   * for authentication or routing.
   */
  bot_agent?: string;
}

/** proto: UploadMediaType */
export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4,
} as const;

export interface GetUploadUrlReq {
  filekey?: string;
  /** proto field 2: media_type, see UploadMediaType */
  media_type?: number;
  to_user_id?: string;
  /** 原文件明文大小 */
  rawsize?: number;
  /** 原文件明文 MD5 */
  rawfilemd5?: string;
  /** 原文件密文大小（AES-128-ECB 加密后） */
  filesize?: number;
  /** 缩略图明文大小（IMAGE/VIDEO 时必填） */
  thumb_rawsize?: number;
  /** 缩略图明文 MD5（IMAGE/VIDEO 时必填） */
  thumb_rawfilemd5?: string;
  /** 缩略图密文大小（IMAGE/VIDEO 时必填） */
  thumb_filesize?: number;
  /** 不需要缩略图上传 URL，默认 false */
  no_need_thumb?: boolean;
  /** 加密 key */
  aeskey?: string;
}

export interface GetUploadUrlResp {
  /** 原图上传加密参数 */
  upload_param?: string;
  /** 缩略图上传加密参数，无缩略图时为空 */
  thumb_upload_param?: string;
  /** 完整上传 URL（服务端直接返回，无需客户端拼接） */
  upload_full_url?: string;
}

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2,
} as const;

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  /** stream 信令承载（stream_start / stream_end），仅作流控不展示。 */
  STREAM: 6,
  /** 占位：合并转发，本期 hermitkit 不使用，仅保留协议号位。 */
  MERGED_RECORD: 7,
  /** 占位：不支持类型回退，本期 hermitkit 不使用。 */
  UNSUPPORTED: 8,
  /** 占位：按钮回调，本期 hermitkit 不使用。 */
  BUTTON_CALLBACK: 9,
  /** Agent 一次思考块的完整文本（reasoning）；落 KV 1 条。 */
  THINKING: 10,
  /** 一次工具调用的开始快照（tool_name + args_json）；独立 client_id。 */
  TOOL_CALL_START: 11,
  /** 一次工具调用的结束快照（summary）；独立 client_id；客户端按 tool_call_id 与 START 合并。 */
  TOOL_CALL_RESULT: 12,
} as const;

/** stream 类型；本期仅用 TEXT。 */
export const StreamType = {
  TEXT: 1,
} as const;

/** stream 动作；THINKING/RESULT 为历史值（本期 hermitkit 不使用，保留协议号位），新增 START/END 用作整流信令。 */
export const StreamAction = {
  THINKING: 1,
  RESULT: 2,
  /** 整流开始：在 dispatchReplyFromConfig 之前发，client_id 即整流的 root_id。 */
  START: 3,
  /** 整流结束：finally 阶段无条件发，确保客户端不会永远拉流。 */
  END: 4,
} as const;

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2,
} as const;

export interface TextItem {
  text?: string;
}

/** CDN media reference; aes_key is base64-encoded bytes in JSON. */
export interface CDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  /** 加密类型: 0=只加密fileid, 1=打包缩略图/中图等信息 */
  encrypt_type?: number;
  /** 完整下载 URL（服务端直接返回，无需客户端拼接） */
  full_url?: string;
}

export interface ImageItem {
  /** 原图 CDN 引用 */
  media?: CDNMedia;
  /** 缩略图 CDN 引用 */
  thumb_media?: CDNMedia;
  /** Raw AES-128 key as hex string (16 bytes); preferred over media.aes_key for inbound decryption. */
  aeskey?: string;
  url?: string;
  mid_size?: number;
  thumb_size?: number;
  thumb_height?: number;
  thumb_width?: number;
  hd_size?: number;
}

export interface VoiceItem {
  media?: CDNMedia;
  /** 语音编码类型：1=pcm 2=adpcm 3=feature 4=speex 5=amr 6=silk 7=mp3 8=ogg-speex */
  encode_type?: number;
  bits_per_sample?: number;
  /** 采样率 (Hz) */
  sample_rate?: number;
  /** 语音长度 (毫秒) */
  playtime?: number;
  /** 语音转文字内容 */
  text?: string;
}

export interface FileItem {
  media?: CDNMedia;
  file_name?: string;
  md5?: string;
  len?: string;
}

export interface VideoItem {
  media?: CDNMedia;
  video_size?: number;
  play_length?: number;
  video_md5?: string;
  thumb_media?: CDNMedia;
  thumb_size?: number;
  thumb_height?: number;
  thumb_width?: number;
}

export interface RefMessage {
  message_item?: MessageItem;
  title?: string; // 摘要
}

/** stream 信令载荷；通过 MessageItem.stream_item 承载。 */
export interface StreamItem {
  /** 见 StreamType。 */
  stream_type?: number;
  /** 整流唯一标识，由 InitStream 协商决定（客户端用它把流式 piece 与最终消息关联）。 */
  stream_id?: string;
  /** InitStream 拿到的 ticket，stream_start 时下发给客户端用于订阅。 */
  ilink_stream_ticket?: string;
  /** 流式起始的内容摘要片段（可选）。 */
  digest?: string;
  /** 见 StreamAction；本期 hermitkit 仅用 START / END。 */
  action?: number;
}

/** Agent 一次思考块的完整文本，对应 MessageItemType.THINKING。 */
export interface ThinkingItem {
  /** 完整思考块文本（onReasoningEnd 拿到的 full text）。 */
  text?: string;
}

/** 工具调用开始快照，对应 MessageItemType.TOOL_CALL_START。 */
export interface ToolCallStartItem {
  /** 工具名（如 "shell" / "web_search" / "apply_patch"）；开放集合，无封闭枚举。 */
  tool_name?: string;
  /** SDK 给的工具调用稳定 id；客户端用它合并 START / RESULT 为同一张卡片。 */
  tool_call_id?: string;
  /** 工具入参 JSON 字符串（已序列化，方便客户端原样展示或解析）。 */
  args_json?: string;
}

/** 工具调用结束快照，对应 MessageItemType.TOOL_CALL_RESULT。 */
export interface ToolCallResultItem {
  /** 与同一次调用的 ToolCallStartItem.tool_call_id 相同。 */
  tool_call_id?: string;
  /** 人类可读摘要 / 工具结果文本（含 stdout / stderr / exit_code 等）。 */
  summary?: string;
}

export interface MessageItem {
  type?: number;
  create_time_ms?: number;
  update_time_ms?: number;
  is_completed?: boolean;
  msg_id?: string;
  ref_msg?: RefMessage;
  text_item?: TextItem;
  image_item?: ImageItem;
  voice_item?: VoiceItem;
  file_item?: FileItem;
  video_item?: VideoItem;
  /** stream 信令承载，仅当 type=STREAM(6) 时填。 */
  stream_item?: StreamItem;
  /** 思考块完整文本，仅当 type=THINKING(10) 时填。 */
  thinking_item?: ThinkingItem;
  /** 工具调用开始快照，仅当 type=TOOL_CALL_START(11) 时填。 */
  tool_call_start_item?: ToolCallStartItem;
  /** 工具调用结束快照，仅当 type=TOOL_CALL_RESULT(12) 时填。 */
  tool_call_result_item?: ToolCallResultItem;
}

/** Unified iLink message. */
export interface HermitKitMessage {
  seq?: number;
  message_id?: bigint;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  delete_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: MessageItem[];
  context_token?: string;
  /** trace 树根；= stream_start 信令的 root message_id；同一条流里所有节点共享。 */
  root_id?: bigint | string;
  /** trace 树父节点的 client_id；subagent 时填，本期空。 */
  parent_id?: string;
}

/** GetUpdates request: bytes fields are base64 strings in JSON. */
export interface GetUpdatesReq {
  /** @deprecated compat only, will be removed */
  sync_buf?: string;
  /** Full context buf cached locally; send "" when none (first request or after reset). */
  get_updates_buf?: string;
}

/** GetUpdates response: bytes fields are base64 strings in JSON. */
export interface GetUpdatesResp {
  ret?: number;
  /** Error code returned by the server (e.g. -14 = session timeout). Present when request fails. */
  errcode?: number;
  errmsg?: string;
  msgs?: HermitKitMessage[];
  /** @deprecated compat only */
  sync_buf?: string;
  /** Full context buf to cache locally and send on next request. */
  get_updates_buf?: string;
  /** Server-suggested timeout (ms) for the next getUpdates long-poll. */
  longpolling_timeout_ms?: number;
}

/** SendMessage request: wraps a single iLink message. */
export interface SendMessageReq {
  msg?: HermitKitMessage;
}

export interface SendMessageResp {
  // empty
}

/** Typing status: 1 = typing (default), 2 = cancel typing. */
export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2,
} as const;

/** SendTyping request: send a typing indicator to a user. */
export interface SendTypingReq {
  ilink_user_id?: string;
  typing_ticket?: string;
  /** 1=typing (default), 2=cancel typing */
  status?: number;
}

export interface SendTypingResp {
  ret?: number;
  errmsg?: string;
}

/** GetConfig response: bot config including typing_ticket. */
export interface GetConfigResp {
  ret?: number;
  errmsg?: string;
  /** Base64-encoded typing ticket for sendTyping. */
  typing_ticket?: string;
}

/** GenMessageIdWithCliId request: exchange a client-generated client_id for a server-assigned uint64 message_id. */
export interface GenMessageIdWithCliIdReq {
  client_id?: string;
}

/** GenMessageIdWithCliId response. */
export interface GenMessageIdWithCliIdResp {
  ret?: number;
  errmsg?: string;
  /** Server-assigned uint64 message id. */
  message_id?: bigint;
}

/** proto: NotifyStopReq — notify server when the channel client is stopping. */
export interface NotifyStopReq {
  base_info?: BaseInfo;
}

/** proto: NotifyStopResp */
export interface NotifyStopResp {
  ret?: number;
  errmsg?: string;
}

/** proto: NotifyStartReq — notify server when the channel client is starting. */
export interface NotifyStartReq {
  base_info?: BaseInfo;
}

/** proto: NotifyStartResp */
export interface NotifyStartResp {
  ret?: number;
  errmsg?: string;
}

/** One historical message uploaded by the plugin. */
export interface ImportHistoryMessage {
  /** Plugin-generated idempotency key; stable across retries of the same local message. */
  client_id: string;
  /** MessageType: 1 = user, 2 = bot. */
  message_type: number;
  /** Original creation time (UTC ms). */
  create_time_ms: number;
  item_list: MessageItem[];
}

/**
 * SDK input for one batch of historical messages. On the wire, the SDK sends
 * the message array as gzip-compressed UTF-8 JSON, Base64-encoded in
 * `encoded_messages`, with `encoded: true` and `compression: "gzip"`.
 * Callers continue to supply a normal array here.
 */
export interface ImportHistoryMsgsReq {
  session_id: string;
  messages: ImportHistoryMessage[];
}

/**
 * HermitKit AppSvr envelope. The response body is empty; `errcode` carries the
 * result: 0 ok, 1001 auth/binding, 1002 invalid argument, 1005 storage failure (retryable).
 */
export interface ImportHistoryMsgsResp {
  errcode?: number;
}

/** Report a completed turn; notification settings and recipient are stored server-side. */
export interface SessionCompleteReq {
  session_id: string;
}

export interface SessionCompleteResp {
  errcode: number;
}

/** Bound user's ilink user_id; the server verifies their relation to the authenticated bot. */
export interface LogoutReq {
  userid: string;
}

/** AppSvr result for an explicit bot-initiated logout. */
export interface LogoutResp {
  errcode: number;
  errmsg?: string;
}

/** AppSvr heartbeat, authenticated with the current bot token. */
export interface BeatResp {
  errcode: number;
  errmsg?: string;
}

/** Bound user's ilink user_id whose server-side heartbeat is queried. */
export interface GetLastBeatReq {
  id: string;
}

export interface GetLastBeatResp {
  errcode: number;
  errmsg?: string;
  data?: { last_beat_ms?: string | number };
}

// ---------------------------------------------------------------------------
// Stream protocol (ilink quic stream) — 拷自 dev/buttons-stream
// ---------------------------------------------------------------------------

export interface InitStreamReq {
  /** 16 字节，base64 编码后放在 JSON 里。 */
  device_id?: string;
  client_stream_id?: string;
  /** StreamBusinessType；实际取值由 stream sender 侧的业务常量决定。 */
  business_type?: number;
}

export interface InitStreamResp {
  base_response?: { ret?: number; errmsg?: string };
  server_begin_time_ms?: number;
  server_end_time_ms?: number;
  stream_ticket?: string;
}

export interface PieceItem {
  /** Piece 序号，从 1 开始自增。 */
  piece_seq?: number;
  /** Piece 数据（bytes），JSON 里 base64 编码。内容是 StreamPiece 的 JSON 序列化。 */
  piece_data?: string;
}

export const AbortType = {
  ILINK_ABORT: 1,
  BUSINESS_ABORT: 2,
  CLIENT_ABORT: 3,
} as const;

export interface AbortInfo {
  abort_type?: number;
  abort_detail_error_code?: number;
  abort_detail_error_msg?: string;
}

export interface SyncStreamReq {
  /** 16 字节，base64 编码后放在 JSON 里。 */
  device_id?: string;
  client_stream_id?: string;
  /** StreamBusinessType；实际取值由 stream sender 侧的业务常量决定。 */
  business_type?: number;
  up_piece_list?: PieceItem[];
  /** 上行流结束时填最后一个 piece_seq；0 表示未结束。 */
  end_up_piece_seq?: number;
  stream_ticket?: string;
  /** 客户端主动 abort 时填。 */
  abort_info?: AbortInfo;
}

export interface SyncStreamResp {
  base_response?: { ret?: number; errmsg?: string };
  client_stream_id?: string;
  down_piece_list?: PieceItem[];
  /** 下行流结束时非零。 */
  end_down_piece_seq?: number;
  whole_down_stream_md5?: string;
  max_up_piece_size?: number;
  /** 服务端建议的下次 SyncStream 最大间隔 (ms)。 */
  next_sync_stream_max_interval?: number;
  /** CGI 超时 (ms)。 */
  cgi_timeout?: number;
  abort_info?: AbortInfo;
}
