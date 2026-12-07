import crypto from "node:crypto";

import type { StreamPiece } from "./stream-piece.js";

const TEXT_PIECE_CHAR_LIMIT = 40;
const TEXT_FLUSH_INTERVAL_MS = 100;

export type BufferedTextKind = "result" | "thinking";

/** One text node; input snapshots and the final full value stay independent of wire chunks. */
export class StreamTextBuffer {
  readonly clientId = crypto.randomUUID();
  text = "";
  private pending = "";
  private emitted = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly kind: BufferedTextKind,
    private readonly rootId: bigint,
    private readonly emit: (piece: StreamPiece) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  update(text: string, ending: boolean): void {
    const extendsSnapshot = text.startsWith(this.text);
    const delta = extendsSnapshot ? text.slice(this.text.length) : text;
    this.text = text;

    // A corrected terminal snapshot is authoritative. Appending it again as a
    // delta would briefly duplicate the whole reply before the end frame.
    if (ending && !extendsSnapshot) {
      this.clearTimer();
      this.pending = this.emitted ? "" : text;
    } else {
      if (!extendsSnapshot) this.flush();
      this.pending += delta;
    }

    const characters = Array.from(this.pending);
    if (characters.length >= TEXT_PIECE_CHAR_LIMIT) {
      this.clearTimer();
      const completeLength = characters.length - characters.length % TEXT_PIECE_CHAR_LIMIT;
      this.pending = characters.slice(completeLength).join("");
      for (let offset = 0; offset < completeLength; offset += TEXT_PIECE_CHAR_LIMIT) {
        this.emitDelta(characters.slice(offset, offset + TEXT_PIECE_CHAR_LIMIT).join(""));
      }
    }
    if (!ending) this.scheduleFlush();
  }

  flush(): void {
    this.clearTimer();
    if (!this.pending) return;
    const delta = this.pending;
    this.pending = "";
    this.emitDelta(delta);
  }

  end(): void {
    this.flush();
    if (!this.emitted) this.emitDelta("");
    this.closed = true;
    this.emit({ kind: this.kind, client_id: this.clientId, root_id: this.rootId, phase: "end", full: this.text });
  }

  discard(): void {
    this.closed = true;
    this.clearTimer();
    this.pending = "";
  }

  private emitDelta(delta: string): void {
    this.emit({
      kind: this.kind,
      client_id: this.clientId,
      root_id: this.rootId,
      phase: this.emitted ? "update" : "start",
      delta,
    });
    this.emitted = true;
  }

  private scheduleFlush(): void {
    if (!this.pending || this.timer !== undefined || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.closed) return;
      try {
        this.flush();
      } catch (error) {
        this.discard();
        this.onError(error);
      }
    }, TEXT_FLUSH_INTERVAL_MS);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
