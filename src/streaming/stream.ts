import crypto from "node:crypto";

import { initStream, syncStream } from "../api/api.js";
import type { HermitKitApiOptions } from "../api/api.js";
import type { PieceItem, SyncStreamResp } from "../api/types.js";
import { AbortType } from "../api/types.js";
import { getOrCreateDeviceId } from "../auth/accounts.js";
import { logger } from "../util/logger.js";

import { encodeStreamPiece } from "./stream-piece.js";
import type { StreamPiece } from "./stream-piece.js";

/**
 * StreamBusinessType used by the iLink trace + content stream protocol.
 *
 * Adopted from the current stream business allocation; the value in
 * `types.ts` JSDoc is illustrative — the actual wire value is what the server
 * accepts.
 */
const STREAM_BUSINESS_TYPE = 15;

export type StreamSenderOptions = HermitKitApiOptions & {
  /** Required: per-account device_id is keyed off this. */
  accountId: string;
};

/**
 * Manages a single uplink stream session.
 *
 * Lifecycle:
 *   1. `init()`     — call `web_init_stream` to obtain a `stream_ticket`.
 *   2. `sendPiece()` × N — push `StreamPiece` frames; piece_seq auto-increments.
 *   3. `end()`       — flush + signal `end_up_piece_seq`.
 *
 * Failures inside `sendPiece` are recovered transparently: the failed pieces
 * are kept in `pendingPieces` and prepended (with their original piece_seq) to
 * the next `sendPiece`/`end`/`abort` call so the server sees a contiguous,
 * monotonically-increasing piece_seq sequence.
 *
 * Use `abort(reason)` to send a `CLIENT_ABORT` notification when the upstream
 * caller wants to terminate the stream early (e.g. context cancellation).
 *
 * Carved out of dev/buttons-stream:src/streaming/stream.ts; adapted to the
 * hermitkit `StreamPiece` schema by replacing the inline `StreamPieceData` union
 * with the shared definition from `./stream-piece.ts`.
 */
export class HermitKitStreamSender {
  private readonly opts: StreamSenderOptions;
  private readonly deviceId: string;
  private readonly clientStreamId: string;
  private streamTicket: string | undefined;
  private pieceSeq = 0;
  private ended = false;

  /**
   * Pieces from a previous `sendPiece` / `end` call that failed to reach the
   * server. They are prepended to the next syncStream request so the server
   * receives them with the original piece_seq values (true retry, not
   * accumulation).
   */
  private pendingPieces: PieceItem[] = [];
  /** pieceSeq value before pending pieces were assigned; used for rollback. */
  private seqBeforePending = 0;

  constructor(opts: StreamSenderOptions) {
    this.opts = opts;
    this.deviceId = getOrCreateDeviceId(opts.accountId);
    this.clientStreamId = `${opts.accountId}:${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  }

  /** Call web_init_stream to obtain a stream_ticket. Must run before sendPiece. */
  async init(): Promise<void> {
    let resp;
    try {
      resp = await initStream({
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        accountId: this.opts.accountId,
        body: {
          device_id: this.deviceId,
          client_stream_id: this.clientStreamId,
          business_type: STREAM_BUSINESS_TYPE,
        },
      });
    } catch (err) {
      logger.warn(
        `HermitKitStreamSender.init: initStream threw streamId=${this.clientStreamId} err=${String(err)}`,
      );
      throw err;
    }

    if (resp.base_response?.ret && resp.base_response.ret !== 0) {
      logger.warn(
        `HermitKitStreamSender.init: ret=${resp.base_response.ret} errmsg=${resp.base_response.errmsg ?? ""} streamId=${this.clientStreamId}`,
      );
      throw new Error(
        `initStream failed: ret=${resp.base_response.ret} errmsg=${resp.base_response.errmsg ?? ""}`,
      );
    }

    if (!resp.stream_ticket) {
      logger.warn(
        `HermitKitStreamSender.init: no stream_ticket in response streamId=${this.clientStreamId}`,
      );
      throw new Error("initStream: no stream_ticket in response");
    }

    this.streamTicket = resp.stream_ticket;
    logger.debug(`HermitKitStreamSender.init: streamId=${this.clientStreamId}`);
  }

  /**
   * Send a single piece on the stream. piece_seq auto-increments from 1.
   *
   * If a previous request failed, the unsent pieces are automatically
   * prepended to this request so they are retried with their original
   * piece_seq values.
   */
  async sendPiece(piece: StreamPiece): Promise<SyncStreamResp> {
    return this.sendPieces([piece]);
  }

  /** Send ordered pieces together. An empty batch retries pending pieces without assigning new seqs. */
  async sendPieces(batch: readonly StreamPiece[]): Promise<SyncStreamResp> {
    this.assertReady();
    if (batch.length === 0 && this.pendingPieces.length === 0) {
      throw new Error("HermitKitStreamSender.sendPieces: no pieces to send");
    }

    const seqBefore = this.pendingPieces.length > 0 ? this.seqBeforePending : this.pieceSeq;
    const pendingCount = this.pendingPieces.length;
    // After a failure pieceSeq is rolled back, but pending pieces retain their
    // original seqs. New frames must start AFTER those seqs, never reuse them.
    this.pieceSeq = this.pendingPieces.at(-1)?.piece_seq ?? this.pieceSeq;
    const pieces: PieceItem[] = [...this.pendingPieces];
    for (const piece of batch) {
      pieces.push({ piece_seq: ++this.pieceSeq, piece_data: encodeStreamPiece(piece) });
    }

    try {
      const resp = await syncStream({
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        accountId: this.opts.accountId,
        body: {
          device_id: this.deviceId,
          client_stream_id: this.clientStreamId,
          business_type: STREAM_BUSINESS_TYPE,
          up_piece_list: pieces,
          end_up_piece_seq: 0,
        },
      });
      this.checkAbort(resp);

      this.pendingPieces = [];
      this.seqBeforePending = 0;
      const message = `HermitKitStreamSender.sendPieces: seq=${this.pieceSeq} batch=${pieces.length} retried=${pendingCount} streamId=${this.clientStreamId}`;
      if (pendingCount > 0) logger.info(message);
      else logger.debug(message);
      return resp;
    } catch (err) {
      // Roll back: keep all pieces (current + previously-pending) for retry,
      // and restore pieceSeq to the pre-assignment checkpoint.
      this.pendingPieces = pieces;
      this.seqBeforePending = seqBefore;
      this.pieceSeq = seqBefore;
      const seqs = pieces.map((p) => p.piece_seq).join(",");
      logger.warn(
        `HermitKitStreamSender.sendPieces: failed — kept pendingSeqs=[${seqs}] rolledBackTo=${seqBefore} streamId=${this.clientStreamId} err=${String(err)}`,
      );
      throw err;
    }
  }

  /**
   * Signal that the uplink stream has ended.
   *
   * Optionally sends a final piece in the same request as the end marker.
   * Any pending (previously-failed) pieces are flushed in the same batch so
   * the server sees a contiguous tail.
   */
  async end(finalPiece?: StreamPiece): Promise<SyncStreamResp> {
    this.assertReady();

    this.pieceSeq = (this.pendingPieces.at(-1)?.piece_seq ?? this.pieceSeq) + 1;
    const tailPiece: PieceItem = {
      piece_seq: this.pieceSeq,
      piece_data: finalPiece
        ? encodeStreamPiece(finalPiece)
        : Buffer.from(JSON.stringify({}), "utf-8").toString("base64"),
    };

    const pieces: PieceItem[] = [...this.pendingPieces, tailPiece];
    const pendingCarried = this.pendingPieces.length;

    this.ended = true;

    let resp: SyncStreamResp;
    try {
      resp = await syncStream({
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        accountId: this.opts.accountId,
        body: {
          device_id: this.deviceId,
          client_stream_id: this.clientStreamId,
          business_type: STREAM_BUSINESS_TYPE,
          up_piece_list: pieces,
          end_up_piece_seq: this.pieceSeq,
        },
      });
      this.checkAbort(resp);
    } catch (err) {
      const seqs = pieces.map((p) => p.piece_seq).join(",");
      logger.warn(
        `HermitKitStreamSender.end: failed — endSeq=${this.pieceSeq} batch=${pieces.length} carriedPending=${pendingCarried} seqs=[${seqs}] streamId=${this.clientStreamId} err=${String(err)}`,
      );
      throw err;
    }

    this.pendingPieces = [];
    this.seqBeforePending = 0;
    if (pendingCarried > 0) {
      logger.info(
        `HermitKitStreamSender.end: endSeq=${this.pieceSeq} batch=${pieces.length} retried=${pendingCarried} streamId=${this.clientStreamId}`,
      );
    } else {
      logger.debug(
        `HermitKitStreamSender.end: endSeq=${this.pieceSeq} batch=${pieces.length}`,
      );
    }
    return resp;
  }

  /**
   * Send a client-side abort signal (`CLIENT_ABORT`).
   *
   * Marks the sender as ended; any subsequent sendPiece/end calls will throw.
   */
  async abort(errorMsg?: string): Promise<SyncStreamResp> {
    this.assertReady();
    this.ended = true;

    let resp: SyncStreamResp;
    try {
      resp = await syncStream({
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        accountId: this.opts.accountId,
        body: {
          device_id: this.deviceId,
          client_stream_id: this.clientStreamId,
          business_type: STREAM_BUSINESS_TYPE,
          up_piece_list: [],
          end_up_piece_seq: this.pieceSeq || 1,
          abort_info: {
            abort_type: AbortType.CLIENT_ABORT,
            abort_detail_error_code: 0,
            abort_detail_error_msg: errorMsg ?? "client abort",
          },
        },
      });
    } catch (err) {
      logger.warn(
        `HermitKitStreamSender.abort: failed streamId=${this.clientStreamId} reason=${errorMsg ?? "client abort"} err=${String(err)}`,
      );
      throw err;
    }

    logger.debug(
      `HermitKitStreamSender.abort: streamId=${this.clientStreamId} reason=${errorMsg ?? "client abort"}`,
    );
    return resp;
  }

  get currentPieceSeq(): number {
    return this.pieceSeq;
  }

  get streamId(): string {
    return this.clientStreamId;
  }

  get ticket(): string | undefined {
    return this.streamTicket;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  private assertReady(): void {
    if (!this.streamTicket) {
      throw new Error("HermitKitStreamSender: not initialized — call init() first");
    }
    if (this.ended) {
      throw new Error("HermitKitStreamSender: stream already ended");
    }
  }

  private checkAbort(resp: SyncStreamResp): void {
    if (resp.abort_info?.abort_type) {
      const info = resp.abort_info;
      logger.warn(
        `HermitKitStreamSender: server abort type=${info.abort_type} code=${info.abort_detail_error_code} msg=${info.abort_detail_error_msg}`,
      );
      this.ended = true;
      throw new Error(
        `Stream aborted: type=${info.abort_type} code=${info.abort_detail_error_code} msg=${info.abort_detail_error_msg ?? ""}`,
      );
    }

    if (resp.base_response?.ret && resp.base_response.ret !== 0) {
      logger.warn(
        `HermitKitStreamSender: syncStream error ret=${resp.base_response.ret} errmsg=${resp.base_response.errmsg}`,
      );
      throw new Error(
        `syncStream failed: ret=${resp.base_response.ret} errmsg=${resp.base_response.errmsg ?? ""}`,
      );
    }
  }
}
