import crypto from "node:crypto";

import { genMessageIdWithCliId } from "../api/api.js";
import type { HermitKitApiOptions } from "../api/api.js";
import { MessageItemType, StreamAction, StreamType } from "../api/types.js";
import type { MessageItem } from "../api/types.js";
import { sendMessageHermitKit, sendStreamSignalHermitKit } from "../messaging/send.js";
import { logger } from "../util/logger.js";
import {
  clearActiveStreamContext,
  setActiveStreamContext,
} from "./active-stream-context.js";
import type { StreamPiece } from "./stream-piece.js";
import { StreamPipeline } from "./stream-pipeline.js";
import { HermitKitStreamSender } from "./stream.js";
import { StreamTextBuffer, type BufferedTextKind } from "./text-buffer.js";

type OpenTextNode = {
  clientId: string;
  accumulated: string;
  lastEmitted: string;
};

export type HermitKitStreamSessionOptions = HermitKitApiOptions & {
  accountId: string;
  contextToken?: string;
  groupId?: string;
  /** Optional iLink session identifier carried by all stream messages. */
  sessionId?: string;
  /** Delay before removing stream attachment context. Defaults to 30 seconds. */
  contextClearDelayMs?: number;
  /**
   * `auto` (default): the SDK writes thinking/tool/result items to KV itself
   * with random client_ids. `manual`: pieces are only streamed; the caller
   * writes every item via `persistItem` with client_ids it chooses (e.g. ids
   * that must match a later history upload).
   */
  persist?: "auto" | "manual";
  /**
   * Recommended for agent integrations: explicitly set true. Defaults to false.
   * When true, normal updates resolve after enqueueing;
   * text is flushed at 40 code points / 100ms and ready pieces are batched.
   * Node completion and end() still wait for delivery and required persistence.
   */
  buffered?: boolean;
  /** @internal Client facade lifecycle hook. */
  onClosed?: (session: HermitKitStreamSession) => void;
  /** @internal Runs only after successful whole-stream output, never on abort/failure. */
  onCompleted?: (session: HermitKitStreamSession) => void;
};

/**
 * Framework-neutral high-level stream session.
 *
 * `sendResult` and `sendThinking` accept full accumulated snapshots. The SDK
 * computes deltas for start/update pieces and sends the full value in the end
 * piece. Result completion also persists one final TEXT message with the same
 * client_id/message_id as the live bubble.
 */
export class HermitKitStreamSession {
  private sender: HermitKitStreamSender | null = null;
  private pipeline: StreamPipeline | null = null;
  private rootClientId: string | null = null;
  private rootMessageId = 0n;
  private started = false;
  private ended = false;
  private streamCtxClearScheduled = false;
  private closedNotified = false;
  private openResult: OpenTextNode | null = null;
  private openThinking: OpenTextNode | null = null;
  private readonly manualPersist: boolean;
  private readonly bufferedNodes = new Map<BufferedTextKind, StreamTextBuffer>();
  private readonly bufferedCompletions = new Set<Promise<void>>();
  private bufferedFailure?: Error;
  private cancelled = false;
  private endTask?: Promise<void>;
  private endSignalTask?: Promise<void>;

  private readonly opts: HermitKitStreamSessionOptions;

  constructor(
    opts: HermitKitStreamSessionOptions,
    private readonly to: string,
  ) {
    this.opts = { ...opts };
    this.manualPersist = opts.persist === "manual";
  }

  /** Initialize the uplink and publish the HTTP STREAM/START signal. */
  async start(): Promise<void> {
    if (this.started) return;
    if (this.ended) throw new Error("stream session already ended");

    const sender = new HermitKitStreamSender({
      baseUrl: this.opts.baseUrl,
      token: this.opts.token,
      timeoutMs: this.opts.timeoutMs,
      accountId: this.opts.accountId,
    });
    await sender.init();
    this.sender = sender;
    this.rootClientId = crypto.randomUUID();

    try {
      this.rootMessageId = await genMessageIdWithCliId({
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        cliId: this.rootClientId,
        timeoutMs: this.opts.timeoutMs,
      });
      if (this.rootMessageId === 0n) {
        throw new Error("stream root message_id is missing");
      }

      await sendStreamSignalHermitKit({
        to: this.to,
        clientId: this.rootClientId,
        messageId: this.rootMessageId,
        sessionId: this.opts.sessionId,
        streamItem: {
          stream_type: StreamType.TEXT,
          stream_id: sender.streamId,
          ilink_stream_ticket: sender.ticket,
          action: StreamAction.START,
        },
        opts: {
          baseUrl: this.opts.baseUrl,
          token: this.opts.token,
          timeoutMs: this.opts.timeoutMs,
          contextToken: this.opts.contextToken,
          groupId: this.opts.groupId,
        },
      });

      const pipeline = new StreamPipeline({
        sender,
        rootId: this.rootMessageId,
        autoPersist: !this.manualPersist,
        buffered: this.opts.buffered,
        beforePush: this.opts.buffered ? () => this.closeBufferedNodes() : undefined,
        genMessageId: (cliId) => genMessageIdWithCliId({
          baseUrl: this.opts.baseUrl,
          token: this.opts.token,
          cliId,
          timeoutMs: this.opts.timeoutMs,
        }),
        sendItem: async ({ clientId, messageId, item, rootId, parentId }) => {
          await sendMessageHermitKit({
            to: this.to,
            opts: {
              baseUrl: this.opts.baseUrl,
              token: this.opts.token,
              timeoutMs: this.opts.timeoutMs,
              contextToken: this.opts.contextToken,
              groupId: this.opts.groupId,
            },
            clientId,
            messageId,
            rootId,
            parentId,
            sessionId: this.opts.sessionId,
            item,
            caller: `stream-session:item:${item.type ?? "unknown"}`,
          });
        },
      });
      this.pipeline = pipeline;
      this.started = true;
      setActiveStreamContext(this.opts.accountId, this.to, {
        rootId: this.rootMessageId,
        pipeline,
        sessionId: this.opts.sessionId,
        groupId: this.opts.groupId,
      });
    } catch (err) {
      if (!sender.isEnded) {
        try {
          await sender.abort(`stream start failed: ${String(err)}`);
        } catch {
          // Preserve the original start error.
        }
      }
      this.ended = true;
      this.notifyClosed();
      throw err;
    }
  }

  /** Push a protocol-level piece. `result` persistence is owned by sendResult. */
  async push(piece: StreamPiece): Promise<void> {
    const pipeline = this.ensureStarted();
    if (piece.root_id !== this.rootMessageId) {
      throw new Error(`piece root_id ${piece.root_id} does not match stream root ${this.rootMessageId}`);
    }
    if (this.opts.buffered) this.closeBufferedNodes();
    pipeline.push(piece);
    if (!this.opts.buffered) await pipeline.drain();
  }

  /**
   * Send a full accumulated result snapshot.
   *
   * First call emits `start`; later calls emit only their delta. `{end:true}`
   * emits `end` and writes the final TEXT message exactly once.
   */
  async sendResult(
    text: string,
    options?: { end?: boolean },
  ): Promise<{ messageId: string }> {
    if (this.opts.buffered) {
      const { node, completion } = this.queueBufferedText("result", text, options?.end === true);
      if (completion) await completion;
      return { messageId: node.clientId };
    }
    const pipeline = this.ensureStarted();
    const shouldEnd = options?.end === true;

    if (!this.openResult) {
      const clientId = crypto.randomUUID();
      this.openResult = { clientId, accumulated: text, lastEmitted: text };
      pipeline.push({
        kind: "result",
        client_id: clientId,
        root_id: this.rootMessageId,
        phase: "start",
        delta: text,
      });
    } else {
      const node = this.openResult;
      const delta = text.startsWith(node.lastEmitted)
        ? text.slice(node.lastEmitted.length)
        : text;
      if (delta) {
        pipeline.push({
          kind: "result",
          client_id: node.clientId,
          root_id: this.rootMessageId,
          phase: "update",
          delta,
        });
      }
      node.accumulated = text;
      node.lastEmitted = text;
    }

    const node = this.openResult;
    if (!node) throw new Error("result node was not created");
    if (shouldEnd) {
      pipeline.push({
        kind: "result",
        client_id: node.clientId,
        root_id: this.rootMessageId,
        phase: "end",
        full: text,
      });
      await pipeline.drain();
      if (!this.manualPersist) {
        const messageId = await this.getMessageIdForClientId(node.clientId);
        await this.persistResult(node.clientId, messageId, text);
      }
      this.openResult = null;
    } else {
      await pipeline.drain();
    }
    return { messageId: node.clientId };
  }

  /**
   * Write one item to KV under a caller-chosen client_id, attached to this
   * stream's root. Intended for `persist: "manual"` streams; the client_id must
   * be unique per sender, because the server indexes (from_user_id, client_id).
   */
  async persistItem(params: { clientId: string; item: MessageItem }): Promise<{ messageId: bigint }> {
    this.ensureStarted();
    const clientId = params.clientId.trim();
    if (!clientId) throw new Error("persistItem requires a client_id");
    if (this.opts.buffered) {
      this.closeBufferedNodes();
      await this.waitForBufferedCompletions();
      this.ensureStarted();
    }
    const messageId = await this.getMessageIdForClientId(clientId);
    if (this.opts.buffered) this.ensureStarted();
    await sendMessageHermitKit({
      to: this.to,
      opts: {
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        contextToken: this.opts.contextToken,
        groupId: this.opts.groupId,
      },
      clientId,
      messageId,
      rootId: this.rootMessageId,
      sessionId: this.opts.sessionId,
      item: params.item,
      caller: `stream-session:persist:${params.item.type ?? "unknown"}`,
    });
    return { messageId };
  }

  /** Send a full accumulated reasoning snapshot. */
  async sendThinking(text: string, options?: { end?: boolean }): Promise<void> {
    if (this.opts.buffered) {
      const { completion } = this.queueBufferedText("thinking", text, options?.end === true);
      if (completion) await completion;
      return;
    }
    const pipeline = this.ensureStarted();
    const shouldEnd = options?.end === true;

    if (!this.openThinking) {
      const clientId = crypto.randomUUID();
      this.openThinking = { clientId, accumulated: text, lastEmitted: text };
      pipeline.push({
        kind: "thinking",
        client_id: clientId,
        root_id: this.rootMessageId,
        phase: "start",
        delta: text,
      });
    } else {
      const node = this.openThinking;
      const delta = text.startsWith(node.lastEmitted)
        ? text.slice(node.lastEmitted.length)
        : text;
      if (delta) {
        pipeline.push({
          kind: "thinking",
          client_id: node.clientId,
          root_id: this.rootMessageId,
          phase: "update",
          delta,
        });
      }
      node.accumulated = text;
      node.lastEmitted = text;
    }

    const node = this.openThinking;
    if (!node) throw new Error("thinking node was not created");
    if (shouldEnd) {
      pipeline.push({
        kind: "thinking",
        client_id: node.clientId,
        root_id: this.rootMessageId,
        phase: "end",
        full: text,
      });
      this.openThinking = null;
    }
    await pipeline.drain();
  }

  async sendToolCallStart(params: {
    toolName: string;
    toolCallId: string;
    args?: unknown;
  }): Promise<void> {
    const pipeline = this.ensureStarted();
    if (this.opts.buffered) this.closeBufferedNodes();
    pipeline.push({
      kind: "tool_call_start",
      client_id: crypto.randomUUID(),
      root_id: this.rootMessageId,
      tool_name: params.toolName,
      tool_call_id: params.toolCallId,
      args_json: safeStringify(params.args),
    });
    if (!this.opts.buffered) await pipeline.drain();
  }

  async sendToolCallResult(params: {
    toolCallId: string;
    result?: unknown;
  }): Promise<void> {
    const pipeline = this.ensureStarted();
    if (this.opts.buffered) this.closeBufferedNodes();
    pipeline.push({
      kind: "tool_call_result",
      client_id: crypto.randomUUID(),
      root_id: this.rootMessageId,
      tool_call_id: params.toolCallId,
      summary: formatValue(params.result),
    });
    if (!this.opts.buffered) await pipeline.drain();
  }

  async sendToolCall(params: {
    toolName: string;
    toolCallId: string;
    args?: unknown;
    result?: unknown;
  }): Promise<void> {
    await this.sendToolCallStart(params);
    await this.sendToolCallResult(params);
  }

  /** Send piece-only command/patch progress. */
  async sendToolProgress(params: {
    toolCallId: string;
    itemKind: "command" | "patch";
    progressText?: string;
    summary?: string;
    clientId?: string;
  }): Promise<void> {
    const pipeline = this.ensureStarted();
    if (this.opts.buffered) this.closeBufferedNodes();
    pipeline.push({
      kind: "tool_progress",
      client_id: params.clientId ?? crypto.randomUUID(),
      root_id: this.rootMessageId,
      tool_call_id: params.toolCallId,
      item_kind: params.itemKind,
      progress_text: params.progressText,
      summary: params.summary,
    });
    if (!this.opts.buffered) await pipeline.drain();
  }

  async sendCompaction(phase: "start" | "end"): Promise<void> {
    const pipeline = this.ensureStarted();
    if (this.opts.buffered) this.closeBufferedNodes();
    pipeline.push({
      kind: phase === "start" ? "compaction_start" : "compaction_end",
      client_id: crypto.randomUUID(),
      root_id: this.rootMessageId,
    });
    if (!this.opts.buffered) await pipeline.drain();
  }

  /** Finish open nodes, end the WS uplink, and always publish STREAM/END. */
  end(): Promise<void> {
    if (!this.opts.buffered) return this.endSession();
    return this.endTask ??= this.endSession();
  }

  private async endSession(): Promise<void> {
    if (this.ended) return;
    if (!this.started) {
      this.ended = true;
      this.notifyClosed();
      return;
    }
    this.ended = true;
    let firstError: unknown;
    try {
      await this.finalizeOpenNodes();
      if (!this.cancelled) {
        await this.pipeline?.drain();
        if (!this.cancelled && this.sender && !this.sender.isEnded) await this.sender.end();
      }
    } catch (err) {
      firstError = err;
      logger.warn(`stream session: end failed err=${String(err)}`);
      if (this.opts.buffered) {
        this.cancelled = true;
        this.discardBufferedNodes();
        await this.pipeline?.abort("buffered stream delivery failed");
        await Promise.allSettled([...this.bufferedCompletions]);
      }
    }

    try {
      await this.sendEndSignal();
    } catch (err) {
      firstError ??= err;
      logger.warn(`stream session: END signal failed err=${String(err)}`);
    } finally {
      this.scheduleStreamContextClear();
      this.notifyClosed();
    }
    if (firstError) throw firstError;
    if (!this.cancelled && !this.pipeline?.hasDeliveryFailure) this.opts.onCompleted?.(this);
  }

  /** Abort queued pieces and still publish STREAM/END so clients stop waiting. */
  async abort(reason?: string): Promise<void> {
    if (this.ended && (!this.opts.buffered || this.closedNotified)) return;
    this.ended = true;
    this.cancelled = true;
    this.discardBufferedNodes();
    try {
      if (this.pipeline) {
        await this.pipeline.abort(reason);
      } else if (this.sender && !this.sender.isEnded) {
        await this.sender.abort(reason);
      }
    } catch (err) {
      logger.warn(`stream session: abort failed err=${String(err)}`);
    }
    if (this.opts.buffered) await Promise.allSettled([...this.bufferedCompletions]);
    try {
      await this.sendEndSignal();
    } catch (err) {
      logger.warn(`stream session: END after abort failed err=${String(err)}`);
    } finally {
      this.scheduleStreamContextClear();
      this.notifyClosed();
    }
  }

  get rootId(): bigint {
    return this.rootMessageId;
  }

  get streamId(): string | undefined {
    return this.sender?.streamId;
  }

  private ensureStarted(): StreamPipeline {
    if (this.ended) throw new Error("stream session already ended");
    if (!this.started || !this.pipeline) {
      throw new Error("stream session not started — call start() first");
    }
    if (this.bufferedFailure) throw this.bufferedFailure;
    this.pipeline.assertHealthy();
    return this.pipeline;
  }

  private queueBufferedText(kind: BufferedTextKind, text: string, ending: boolean): {
    node: StreamTextBuffer;
    completion?: Promise<void>;
  } {
    const pipeline = this.ensureStarted();
    // A kind change is a node boundary. Queue the old node's tail before the
    // next node, without making the caller wait for its network requests.
    this.closeBufferedNode(kind === "result" ? "thinking" : "result");
    let node = this.bufferedNodes.get(kind);
    if (!node) {
      node = new StreamTextBuffer(kind, this.rootMessageId,
        (piece) => pipeline.pushBufferedText(piece), (error) => this.rememberBufferedFailure(error));
      this.bufferedNodes.set(kind, node);
    }
    node.update(text, ending);
    return { node, completion: ending ? this.closeBufferedNode(kind) : undefined };
  }

  private closeBufferedNode(kind: BufferedTextKind): Promise<void> | undefined {
    const node = this.bufferedNodes.get(kind);
    if (!node) return undefined;
    this.bufferedNodes.delete(kind);
    try {
      node.end();
    } catch (error) {
      node.discard();
      this.rememberBufferedFailure(error);
      throw error;
    }
    const completion = this.pipeline!.drain();
    this.bufferedCompletions.add(completion);
    // Completion can be triggered by a kind/tool boundary rather than an
    // awaited end:true. Observe its failure now and report it at the barrier.
    void completion.then(() => this.bufferedCompletions.delete(completion), (error: unknown) => {
      this.bufferedCompletions.delete(completion);
      this.rememberBufferedFailure(error);
    });
    return completion;
  }

  private closeBufferedNodes(): void {
    this.closeBufferedNode("thinking");
    this.closeBufferedNode("result");
  }

  private async waitForBufferedCompletions(): Promise<void> {
    const results = await Promise.allSettled([this.pipeline!.drain(), ...this.bufferedCompletions]);
    if (this.cancelled) return;
    if (this.bufferedFailure) throw this.bufferedFailure;
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private rememberBufferedFailure(error: unknown): void {
    this.bufferedFailure ??= error instanceof Error ? error : new Error(String(error));
  }

  private discardBufferedNodes(): void {
    for (const node of this.bufferedNodes.values()) node.discard();
    this.bufferedNodes.clear();
    if (this.opts.buffered) {
      // Fallback sendText/sendMedia must not attach to a cancelled or failed
      // pipeline. Successful end() keeps its usual late-attachment grace period.
      clearActiveStreamContext(this.opts.accountId, this.to, this.rootMessageId, this.opts.sessionId, this.opts.groupId);
    }
  }

  private async persistResult(clientId: string, messageId: bigint, text: string): Promise<void> {
    await sendMessageHermitKit({
      to: this.to,
      opts: {
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        contextToken: this.opts.contextToken,
        groupId: this.opts.groupId,
      },
      clientId,
      messageId,
      rootId: this.rootMessageId,
      sessionId: this.opts.sessionId,
      item: { type: MessageItemType.TEXT, text_item: { text } },
      caller: "stream-session:result",
    });
  }

  private async getMessageIdForClientId(clientId: string): Promise<bigint> {
    const cached = this.pipeline?.getMessageId(clientId);
    if (cached !== undefined && cached !== 0n) return cached;
    const messageId = await genMessageIdWithCliId({
      baseUrl: this.opts.baseUrl,
      token: this.opts.token,
      cliId: clientId,
      timeoutMs: this.opts.timeoutMs,
    });
    if (messageId === 0n) throw new Error(`message_id is missing for client_id=${clientId}`);
    return messageId;
  }

  private async finalizeOpenNodes(): Promise<void> {
    const pipeline = this.pipeline;
    if (!pipeline) return;
    if (this.opts.buffered) {
      this.closeBufferedNodes();
      await this.waitForBufferedCompletions();
      return;
    }
    if (this.openResult) {
      const node = this.openResult;
      pipeline.push({
        kind: "result",
        client_id: node.clientId,
        root_id: this.rootMessageId,
        phase: "end",
        full: node.accumulated,
      });
      await pipeline.drain();
      if (!this.manualPersist) {
        const messageId = await this.getMessageIdForClientId(node.clientId);
        await this.persistResult(node.clientId, messageId, node.accumulated);
      }
      this.openResult = null;
    }
    if (this.openThinking) {
      const node = this.openThinking;
      pipeline.push({
        kind: "thinking",
        client_id: node.clientId,
        root_id: this.rootMessageId,
        phase: "end",
        full: node.accumulated,
      });
      this.openThinking = null;
      await pipeline.drain();
    }
  }

  private sendEndSignal(): Promise<void> {
    if (this.opts.buffered) return this.endSignalTask ??= this.publishEndSignal();
    return this.publishEndSignal();
  }

  private async publishEndSignal(): Promise<void> {
    if (!this.started || !this.sender) return;
    await sendStreamSignalHermitKit({
      to: this.to,
      streamItem: {
        stream_type: StreamType.TEXT,
        stream_id: this.sender.streamId,
        action: StreamAction.END,
      },
      opts: {
        baseUrl: this.opts.baseUrl,
        token: this.opts.token,
        timeoutMs: this.opts.timeoutMs,
        contextToken: this.opts.contextToken,
        groupId: this.opts.groupId,
      },
      rootId: this.rootMessageId,
      sessionId: this.opts.sessionId,
    });
  }

  private scheduleStreamContextClear(): void {
    if (this.streamCtxClearScheduled || !this.started) return;
    this.streamCtxClearScheduled = true;
    const delay = Math.max(0, this.opts.contextClearDelayMs ?? 30_000);
    const timer = setTimeout(() => {
      clearActiveStreamContext(this.opts.accountId, this.to, this.rootMessageId, this.opts.sessionId, this.opts.groupId);
    }, delay);
    timer.unref?.();
  }

  private notifyClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    // A late attachment can reuse the stream root, never its reply token.
    delete this.opts.contextToken;
    this.opts.onClosed?.(this);
  }
}

function safeStringify(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  return safeStringify(value) ?? "";
}
