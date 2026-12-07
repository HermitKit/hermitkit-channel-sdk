import { sendMessage as sendMessageApi, genMessageIdWithCliId } from "../api/api.js";
import type { HermitKitApiOptions } from "../api/api.js";
import { logger } from "../util/logger.js";
import { generateId } from "../util/random.js";
import type { MessageItem, SendMessageReq, StreamItem } from "../api/types.js";
import { MessageItemType, MessageState, MessageType } from "../api/types.js";
import type { UploadedFileInfo } from "../cdn/upload.js";
import type { StreamPipeline } from "../streaming/stream-pipeline.js";

export { StreamingMarkdownFilter } from "./markdown-filter.js";

function generateClientId(): string {
  return generateId("hermitkit-sdk");
}

/**
 * Send a single MessageItem downstream.
 *
 * Backward-compatible: callers may still pass `{ to, text, opts }` to send a
 * plain TEXT item; in that case a fresh client_id is generated and no
 * root_id / parent_id is set.
 *
 * Streaming-aware callers may instead pass:
 *   - `clientId` to control the message client_id (e.g. so it matches a
 *     previously-emitted stream piece's client_id),
 *   - `rootId` to thread the message under a stream's root,
 *   - `parentId` to point at a parent node (subagent path; unused this
 *     iteration but accepted on the wire),
 *   - `item` to carry a pre-built MessageItem (THINKING / TOOL_CALL_START /
 *     TOOL_CALL_RESULT / STREAM signal); when provided, `text` is ignored.
 */
export async function sendMessageHermitKit(params: {
  to: string;
  text?: string;
  opts: HermitKitApiOptions & { contextToken?: string };
  clientId?: string;
  /**
   * Server-assigned uint64 message_id obtained from genmessageidwithcliid.
   * When omitted the function calls genmessageidwithcliid automatically using
   * the effective clientId so every outbound message carries message_id.
   * Pass explicitly when the caller pre-generated it (e.g. stream pipeline KV
   * writes, deliver reuse path) to avoid a redundant round-trip.
   */
  messageId?: bigint;
  rootId?: bigint | string;
  parentId?: string;
  /** Optional iLink session identifier carried as `msg.session_id`. */
  sessionId?: string;
  item?: MessageItem;
  /**
   * Diagnostic label identifying who initiated this send. Helps disambiguate
   * legacy `deliver` callbacks from the new stream pipeline's KV writes when
   * inspecting logs (e.g. duplicate-message investigations). Free-form;
   * suggested values: "deliver", "stream-item", "debug-timing", "slash-cmd",
   * "error-notice", "send-media", "stream-signal".
   */
  caller?: string;
}): Promise<{ messageId: string }> {
  const { to, opts, rootId, parentId, sessionId } = params;
  if (!opts.contextToken) {
    logger.warn(`sendMessageHermitKit: contextToken missing for to=${to}, sending without context`);
  }
  const clientId = params.clientId ?? generateClientId();
  const text = params.text ?? "";
  const item: MessageItem | undefined =
    params.item ?? (text ? { type: MessageItemType.TEXT, text_item: { text } } : undefined);

  // Obtain the server-assigned uint64 message_id; auto-generate if not provided.
  let messageId: bigint | undefined = params.messageId;
  if (messageId === undefined) {
    try {
      messageId = await genMessageIdWithCliId({
        baseUrl: opts.baseUrl,
        token: opts.token,
        cliId: clientId,
      });
    } catch (err) {
      logger.warn(
        `sendMessageHermitKit: genMessageId failed, sending without message_id caller=${params.caller ?? "<unknown>"} err=${String(err)}`,
      );
    }
  }

  const caller = params.caller ?? "<unknown>";
  logger.debug(
    `sendMessageHermitKit: caller=${caller} to=${to} clientId=${clientId} messageId=${messageId ?? "<none>"}` +
      ` itemType=${item?.type ?? "<none>"}` +
      (rootId !== undefined ? ` rootId=${rootId}` : "") +
      (parentId ? ` parentId=${parentId}` : "") +
      (sessionId ? ` sessionId=${sessionId}` : "") +
      ` textLen=${text.length}`,
  );

  const req: SendMessageReq = {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: clientId,
      message_id: messageId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: item ? [item] : undefined,
      context_token: opts.contextToken ?? undefined,
      root_id: rootId,
      parent_id: parentId,
      session_id: sessionId,
    },
  };
  try {
    await sendMessageApi({
      baseUrl: opts.baseUrl,
      token: opts.token,
      timeoutMs: opts.timeoutMs,
      body: req,
    });
  } catch (err) {
    logger.error(
      `sendMessageHermitKit: failed caller=${caller} to=${to} clientId=${clientId} messageId=${messageId ?? "<none>"} err=${String(err)}`,
    );
    throw err;
  }
  return { messageId: clientId };
}

/**
 * Send a stream control signal (STREAM item, action=START/END/...).
 *
 * Used by the trace stream layer to bracket a streaming session:
 *   - START signal: client_id is the stream's root_id; carries `stream_id` +
 *     `ilink_stream_ticket` so the client can subscribe to the uplink stream.
 *   - END signal:   carries the same `stream_id` so the client knows the
 *     stream is closed and final pieces (if any) won't arrive.
 *
 * The signal itself is a regular `sendMessage` request with an item of type
 * `MessageItemType.STREAM (6)` whose `stream_item` carries the action / ids.
 * Returns the signal's client_id (= the rootId for a START signal).
 */
export async function sendStreamSignalHermitKit(params: {
  to: string;
  streamItem: StreamItem;
  opts: HermitKitApiOptions & { contextToken?: string };
  /** Optional explicit client_id; defaults to a fresh generated id. */
  clientId?: string;
  /** Server-assigned uint64 message_id; pass for START, omit for END (auto-generated). */
  messageId?: bigint;
  /** Optional root_id as uint64 (omit for START since clientId itself is the root). */
  rootId?: bigint | string;
  parentId?: string;
  /** Optional iLink session identifier carried as `msg.session_id`. */
  sessionId?: string;
}): Promise<{ messageId: string }> {
  const item: MessageItem = {
    type: MessageItemType.STREAM,
    stream_item: params.streamItem,
  };
  return sendMessageHermitKit({
    to: params.to,
    opts: params.opts,
    clientId: params.clientId,
    messageId: params.messageId,
    rootId: params.rootId,
    parentId: params.parentId,
    sessionId: params.sessionId,
    item,
    caller: `stream-signal:${params.streamItem.action ?? "<no-action>"}`,
  });
}

/**
 * Send one or more MessageItems (optionally preceded by a text caption) downstream.
 * Each item is sent as its own request so that item_list always has exactly one entry.
 *
 * When a `pipeline` is provided (active stream session), each item also gets a
 * corresponding stream piece pushed onto the pipeline so the client sees it in
 * real time:
 *   - TEXT item  → result piece (start + end, same client_id as the sendMessage)
 *   - media item → media piece (same client_id as the sendMessage)
 *
 * Text and media are independent messages with independent client_ids, all
 * correlated by the shared root_id (pieceRootId).
 */
async function sendMediaItems(params: {
  to: string;
  text: string;
  mediaItem: MessageItem;
  /** Plaintext file size in bytes; used for the media piece's unified `size` field. */
  mediaSize: number;
  opts: HermitKitApiOptions & { contextToken?: string };
  label: string;
  rootId?: bigint | string;
  /** Optional iLink session identifier carried as `msg.session_id`. */
  sessionId?: string;
  /** Active stream pipeline; when present, pieces are pushed for real-time UX. */
  pipeline?: StreamPipeline;
  /** BigInt root_id for stream pieces (must be bigint, unlike rootId which accepts string). */
  pieceRootId?: bigint;
}): Promise<{ messageId: string }> {
  const { to, text, mediaItem, mediaSize, opts, label, rootId, sessionId, pipeline, pieceRootId } = params;

  const items: MessageItem[] = [];
  if (text) {
    items.push({ type: MessageItemType.TEXT, text_item: { text } });
  }
  items.push(mediaItem);

  let lastClientId = "";
  for (const item of items) {
    lastClientId = generateClientId();

    // Push stream piece before sending KV so the client sees real-time UX.
    if (pipeline && pieceRootId !== undefined) {
      if (item.type === MessageItemType.TEXT) {
        const itemText = item.text_item?.text ?? "";
        pipeline.push({
          kind: "result",
          client_id: lastClientId,
          root_id: pieceRootId,
          phase: "start",
          delta: itemText,
        });
        pipeline.push({
          kind: "result",
          client_id: lastClientId,
          root_id: pieceRootId,
          phase: "end",
          full: itemText,
        });
      } else {
        pipeline.push({
          kind: "media",
          client_id: lastClientId,
          root_id: pieceRootId,
          type: item.type ?? MessageItemType.IMAGE,
          size: mediaSize,
          image_item: item.image_item,
          video_item: item.video_item,
          file_item: item.file_item,
        });
      }
    }

    let messageId: bigint | undefined;
    try {
      messageId = await genMessageIdWithCliId({
        baseUrl: opts.baseUrl,
        token: opts.token,
        cliId: lastClientId,
      });
    } catch (err) {
      logger.warn(`${label}: genMessageId failed clientId=${lastClientId} err=${String(err)}`);
    }

    const req: SendMessageReq = {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: lastClientId,
        message_id: messageId,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [item],
        context_token: opts.contextToken ?? undefined,
        root_id: rootId,
        session_id: sessionId,
      },
    };
    try {
      await sendMessageApi({
        baseUrl: opts.baseUrl,
        token: opts.token,
        timeoutMs: opts.timeoutMs,
        body: req,
      });
    } catch (err) {
      logger.error(
        `${label}: failed to=${to} clientId=${lastClientId} messageId=${messageId ?? "<none>"} err=${String(err)}`,
      );
      throw err;
    }
  }

  logger.info(`${label}: success to=${to} clientId=${lastClientId}`);
  return { messageId: lastClientId };
}

/**
 * Send an image message downstream using a previously uploaded file.
 * Optionally include a text caption as a separate TEXT item before the image.
 *
 * ImageItem fields:
 *   - media.encrypt_query_param: CDN download param
 *   - media.aes_key: AES key, base64-encoded
 *   - mid_size: original ciphertext file size
 */
export async function sendImageMessageHermitKit(params: {
  to: string;
  text: string;
  uploaded: UploadedFileInfo;
  opts: HermitKitApiOptions & { contextToken?: string };
  rootId?: bigint | string;
  sessionId?: string;
  pipeline?: StreamPipeline;
  pieceRootId?: bigint;
}): Promise<{ messageId: string }> {
  const { to, text, uploaded, opts, rootId, sessionId, pipeline, pieceRootId } = params;
  if (!opts.contextToken) {
    logger.warn(`sendImageMessageHermitKit: contextToken missing for to=${to}, sending without context`);
  }
  logger.info(
    `sendImageMessageHermitKit: to=${to} filekey=${uploaded.filekey} fileSize=${uploaded.fileSize} aeskey=present`,
  );

  const imageItem: MessageItem = {
    type: MessageItemType.IMAGE,
    image_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      mid_size: uploaded.fileSizeCiphertext,
    },
  };

  return sendMediaItems({
    to, text, mediaItem: imageItem, mediaSize: uploaded.fileSize,
    opts, label: "sendImageMessageHermitKit", rootId, sessionId, pipeline, pieceRootId,
  });
}

/**
 * Send a video message downstream using a previously uploaded file.
 * VideoItem: media (CDN ref), video_size (ciphertext bytes).
 * Includes an optional text caption sent as a separate TEXT item first.
 */
export async function sendVideoMessageHermitKit(params: {
  to: string;
  text: string;
  uploaded: UploadedFileInfo;
  opts: HermitKitApiOptions & { contextToken?: string };
  rootId?: bigint | string;
  sessionId?: string;
  pipeline?: StreamPipeline;
  pieceRootId?: bigint;
}): Promise<{ messageId: string }> {
  const { to, text, uploaded, opts, rootId, sessionId, pipeline, pieceRootId } = params;
  if (!opts.contextToken) {
    logger.warn(`sendVideoMessageHermitKit: contextToken missing for to=${to}, sending without context`);
  }

  const videoItem: MessageItem = {
    type: MessageItemType.VIDEO,
    video_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      video_size: uploaded.fileSizeCiphertext,
    },
  };

  return sendMediaItems({
    to, text, mediaItem: videoItem, mediaSize: uploaded.fileSize,
    opts, label: "sendVideoMessageHermitKit", rootId, sessionId, pipeline, pieceRootId,
  });
}

/**
 * Send a file attachment downstream using a previously uploaded file.
 * FileItem: media (CDN ref), file_name, len (plaintext bytes as string).
 * Includes an optional text caption sent as a separate TEXT item first.
 */
export async function sendFileMessageHermitKit(params: {
  to: string;
  text: string;
  fileName: string;
  uploaded: UploadedFileInfo;
  opts: HermitKitApiOptions & { contextToken?: string };
  rootId?: bigint | string;
  sessionId?: string;
  pipeline?: StreamPipeline;
  pieceRootId?: bigint;
}): Promise<{ messageId: string }> {
  const { to, text, fileName, uploaded, opts, rootId, sessionId, pipeline, pieceRootId } = params;
  if (!opts.contextToken) {
    logger.warn(`sendFileMessageHermitKit: contextToken missing for to=${to}, sending without context`);
  }
  const fileItem: MessageItem = {
    type: MessageItemType.FILE,
    file_item: {
      media: {
        encrypt_query_param: uploaded.downloadEncryptedQueryParam,
        aes_key: Buffer.from(uploaded.aeskey).toString("base64"),
        encrypt_type: 1,
      },
      file_name: fileName,
      len: String(uploaded.fileSize),
    },
  };

  return sendMediaItems({
    to, text, mediaItem: fileItem, mediaSize: uploaded.fileSize,
    opts, label: "sendFileMessageHermitKit", rootId, sessionId, pipeline, pieceRootId,
  });
}
