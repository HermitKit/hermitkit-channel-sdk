import path from "node:path";
import type { HermitKitApiOptions } from "../api/api.js";
import { logger } from "../util/logger.js";
import { getMimeFromFilename } from "../media/mime.js";
import { sendFileMessageHermitKit, sendImageMessageHermitKit, sendVideoMessageHermitKit } from "./send.js";
import { uploadFileAttachmentToHermitKit, uploadFileToHermitKit, uploadVideoToHermitKit } from "../cdn/upload.js";
import type { StreamPipeline } from "../streaming/stream-pipeline.js";

/**
 * Upload a local file and send it as an iLink channel message, routing by MIME type:
 *   video/*  → video upload + video message
 *   image/*  → image upload + image message
 *   else     → file upload + file message
 *
 * Used by both the auto-reply deliver path (monitor.ts) and the outbound
 * sendMedia path (channel.ts) so they stay in sync.
 *
 * When `pipeline` is provided (active stream session), each sent item also
 * gets a corresponding stream piece pushed for real-time UX.
 */
export async function sendHermitKitMediaFile(params: {
  filePath: string;
  to: string;
  text: string;
  opts: HermitKitApiOptions & { contextToken?: string };
  cdnBaseUrl: string;
  rootId?: bigint | string;
  /** Optional iLink session identifier carried by the outbound message. */
  sessionId?: string;
  /** Active stream pipeline; when present, media/result pieces are pushed. */
  pipeline?: StreamPipeline;
  /** BigInt root_id for stream pieces. */
  pieceRootId?: bigint;
}): Promise<{ messageId: string }> {
  const { filePath, to, text, opts, cdnBaseUrl, rootId, sessionId, pipeline, pieceRootId } = params;
  const mime = getMimeFromFilename(filePath);
  const uploadOpts: HermitKitApiOptions = { baseUrl: opts.baseUrl, token: opts.token };

  if (mime.startsWith("video/")) {
    logger.info(`[hermitkit] sendHermitKitMediaFile: uploading video filePath=${filePath} to=${to}`);
    const uploaded = await uploadVideoToHermitKit({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[hermitkit] sendHermitKitMediaFile: video upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendVideoMessageHermitKit({ to, text, uploaded, opts, rootId, sessionId, pipeline, pieceRootId });
  }

  if (mime.startsWith("image/")) {
    logger.info(`[hermitkit] sendHermitKitMediaFile: uploading image filePath=${filePath} to=${to}`);
    const uploaded = await uploadFileToHermitKit({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[hermitkit] sendHermitKitMediaFile: image upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
    );
    return sendImageMessageHermitKit({ to, text, uploaded, opts, rootId, sessionId, pipeline, pieceRootId });
  }

  // File attachment: pdf, doc, zip, etc.
  const fileName = path.basename(filePath);
  logger.info(
    `[hermitkit] sendHermitKitMediaFile: uploading file attachment filePath=${filePath} name=${fileName} to=${to}`,
  );
  const uploaded = await uploadFileAttachmentToHermitKit({
    filePath,
    fileName,
    toUserId: to,
    opts: uploadOpts,
    cdnBaseUrl,
  });
  logger.info(
    `[hermitkit] sendHermitKitMediaFile: file upload done filekey=${uploaded.filekey} size=${uploaded.fileSize}`,
  );
  return sendFileMessageHermitKit({ to, text, fileName, uploaded, opts, rootId, sessionId, pipeline, pieceRootId });
}
