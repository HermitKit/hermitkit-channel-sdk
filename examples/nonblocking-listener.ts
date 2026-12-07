import { logger } from "@hermitkit/hermitkit-channel-sdk";
import type { HermitKitClient, InboundMessage } from "@hermitkit/hermitkit-channel-sdk";

/**
 * Copyable plugin example, not an SDK root export.
 * The host must honor cancellation and enforce its own global concurrency/backlog limits.
 * Create a new listener for each binding; do not reuse old work after rebind.
 * processMessage must call client.completeTurn() once the entire reply has been
 * delivered, after checking cancellation and the binding scope.
 */
export async function startNonBlockingListener(
  client: Pick<HermitKitClient, "start" | "stop">,
  processMessage: (message: InboundMessage, signal: AbortSignal) => Promise<void>,
): Promise<() => Promise<void>> {
  const controller = new AbortController();
  const queues = new Map<string, Promise<void>>();
  let stopping: Promise<void> | undefined;

  try {
    await client.start({
      onMessage(message) {
        if (controller.signal.aborted) return;
        const key = message.localSessionId ?? message.sessionId ?? "default";
        const previous = queues.get(key) ?? Promise.resolve();
        const task = previous
          .then(async () => {
            if (!controller.signal.aborted) await processMessage(message, controller.signal);
          })
          .catch((error: unknown) => {
            if (!controller.signal.aborted) logger.error(`agent turn failed: ${String(error)}`);
          });
        queues.set(key, task);
        void task.then(() => {
          if (queues.get(key) === task) queues.delete(key);
        });
        // Do not return task: awaiting it would block subsequent control messages.
      },
      onError: (error) => logger.error(`HermitKit listener failed: ${String(error)}`),
    });
  } catch (error) {
    controller.abort();
    await client.stop();
    throw error;
  }

  return () => {
    stopping ??= (async () => {
      controller.abort();
      try {
        await client.stop();
      } finally {
        await Promise.all(queues.values());
      }
    })();
    return stopping;
  };
}
