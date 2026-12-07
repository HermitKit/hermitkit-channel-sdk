import { ApiNetworkError } from "../api/api.js";
import { logger } from "../util/logger.js";

const MAX_RETRY_DELAY_MS = 60_000;

type Completion = {
  sessionId: string;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
};

/** Reports completed turns immediately; the server decides whether to notify offline users. */
export class SessionCompletionNotifier {
  private readonly pending = new Map<string, Completion>();

  constructor(private readonly send: (sessionId: string, signal: AbortSignal) => Promise<number>) {}

  complete(sessionId: string): void {
    if (this.pending.has(sessionId)) return;
    const completion: Completion = { sessionId, attempts: 0 };
    this.pending.set(sessionId, completion);

    void this.deliver(completion);
  }

  cancel(sessionId: string): void {
    const completion = this.pending.get(sessionId);
    if (!completion) return;
    this.pending.delete(sessionId);
    if (completion.timer !== undefined) clearTimeout(completion.timer);
    completion.controller?.abort();
  }

  /** Cancel network retries and in-flight requests on stop or rebind. */
  clear(): void {
    for (const sessionId of this.pending.keys()) this.cancel(sessionId);
  }

  private schedule(completion: Completion, delayMs: number): void {
    completion.timer = setTimeout(() => {
      completion.timer = undefined;
      void this.deliver(completion);
    }, delayMs);
    completion.timer.unref?.();
  }

  private async deliver(completion: Completion): Promise<void> {
    if (this.pending.get(completion.sessionId) !== completion) return;
    const controller = new AbortController();
    completion.controller = controller;
    completion.attempts += 1;
    try {
      const code = await this.send(completion.sessionId, controller.signal);
      if (this.pending.get(completion.sessionId) !== completion) return;
      this.pending.delete(completion.sessionId);
      if (code === 0) {
        logger.info(`sessionComplete processed sessionid=${completion.sessionId}`);
      } else {
        logger.warn(`sessionComplete stopped sessionid=${completion.sessionId} errcode=${code}`);
      }
    } catch (error) {
      if (this.pending.get(completion.sessionId) !== completion) return;
      if (!(error instanceof ApiNetworkError)) {
        this.pending.delete(completion.sessionId);
        logger.warn(`sessionComplete stopped sessionid=${completion.sessionId} error=${String(error)}`);
        return;
      }
      const delay = Math.min(1_000 * 2 ** Math.min(completion.attempts - 1, 6), MAX_RETRY_DELAY_MS);
      logger.warn(`sessionComplete network retry sessionid=${completion.sessionId} attempt=${completion.attempts} delayMs=${delay}`);
      this.schedule(completion, delay);
    } finally {
      completion.controller = undefined;
    }
  }
}
