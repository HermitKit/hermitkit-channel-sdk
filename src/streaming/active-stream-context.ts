/**
 * Per-turn active stream context registry.
 *
 * When a stream session starts, it registers the turn's rootId and pipeline
 * here (keyed by accountId + recipient + sessionId + groupId) so that facade sendText / sendMedia
 * calls can:
 *   - stamp outbound messages with the same rootId (threading them under the
 *     stream root), and
 *   - push `result` pieces onto the pipeline so message_tool text replies
 *     appear as streaming bubbles in real time.
 *
 * The entry is cleared after the stream closes, so stale state does not leak
 * across turns.
 */

import type { StreamPipeline } from "./stream-pipeline.js";
import { logger } from "../util/logger.js";

export interface ActiveStreamContext {
  rootId: bigint;
  pipeline: StreamPipeline;
  /** Session whose stream this context belongs to; empty/undefined is legacy default. */
  sessionId?: string;
  groupId?: string;
}

/**
 * Use a globalThis-anchored Map so the singleton survives ESM module graph
 * re-evaluation by host framework loaders. Symbol.for() guarantees the same
 * Symbol across evaluations within one Node.js realm.
 */
const REGISTRY_KEY = Symbol.for("hermitkit-channel-sdk:active-stream-contexts");
if (!(REGISTRY_KEY in globalThis)) {
  (globalThis as Record<symbol, unknown>)[REGISTRY_KEY] = new Map<string, ActiveStreamContext>();
}
const activeContexts = (globalThis as Record<symbol, unknown>)[REGISTRY_KEY] as Map<string, ActiveStreamContext>;

function key(accountId: string, to: string, sessionId?: string, groupId?: string): string {
  return JSON.stringify([accountId, to, sessionId ?? "", groupId]);
}

export function setActiveStreamContext(accountId: string, to: string, ctx: ActiveStreamContext): void {
  activeContexts.set(key(accountId, to, ctx.sessionId, ctx.groupId), ctx);
}

export function getActiveStreamContext(
  accountId: string,
  to: string,
  sessionId?: string,
  groupId?: string,
): ActiveStreamContext | undefined {
  return activeContexts.get(key(accountId, to, sessionId, groupId));
}

/**
 * Clear the active stream context for the given account + recipient + session.
 *
 * When `expectedRootId` is provided, the entry is only deleted if its
 * current `rootId` matches. This prevents a stale `setTimeout` callback
 * from an earlier turn from clobbering a newer turn's context when turns
 * overlap (same accountId + to, different rootId).
 */
export function clearActiveStreamContext(
  accountId: string,
  to: string,
  expectedRootId?: bigint,
  sessionId?: string,
  groupId?: string,
): void {
  const k = key(accountId, to, sessionId, groupId);
  const ctx = activeContexts.get(k);
  if (!ctx) return;
  if (expectedRootId !== undefined && ctx.rootId !== expectedRootId) {
    logger.debug(
      `clearActiveStreamContext: skipping, rootId mismatch expected=${expectedRootId} actual=${ctx.rootId}` +
        ` accountId=${accountId} to=${to} sessionId=${sessionId ?? "<default>"}`,
    );
    return;
  }
  activeContexts.delete(k);
}

// ---------------------------------------------------------------------------
// Legacy shims kept for call-sites that only need rootId (sendMedia path).
// ---------------------------------------------------------------------------

export function getActiveStreamRoot(accountId: string, to: string, sessionId?: string, groupId?: string): bigint | undefined {
  return activeContexts.get(key(accountId, to, sessionId, groupId))?.rootId;
}
