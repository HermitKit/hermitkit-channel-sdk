import { beat, getLastBeat } from "../api/api.js";
import { logger } from "../util/logger.js";

const BOT_BEAT_INTERVAL_MS = 3_000;
const USER_BEAT_INTERVAL_MS = 2_000;

interface HeartbeatOptions {
  baseUrl: string;
  token?: string;
  userId?: string;
  abortSignal?: AbortSignal;
}

interface HeartbeatRun {
  options: HeartbeatOptions;
  controller: AbortController;
  beatTimer?: ReturnType<typeof setInterval>;
  userTimer?: ReturnType<typeof setInterval>;
  detachAbort?: () => void;
  sending: boolean;
  reading: boolean;
  lastBeatAt?: number;
}

/** Bot presence reporting and the bound user's server-side heartbeat polling. */
export class HeartbeatMonitor {
  private run?: HeartbeatRun;

  get lastSyncHeartbeatAt(): number | undefined {
    return this.run?.lastBeatAt;
  }

  start(options: HeartbeatOptions): void {
    this.stop();
    if (options.abortSignal?.aborted) return;
    const run: HeartbeatRun = {
      options: { ...options, userId: options.userId?.trim() || undefined },
      controller: new AbortController(), sending: false, reading: false,
    };
    this.run = run;
    if (options.abortSignal) {
      const onAbort = () => { if (this.run === run) this.stop(); };
      options.abortSignal.addEventListener("abort", onAbort, { once: true });
      run.detachAbort = () => options.abortSignal?.removeEventListener("abort", onAbort);
    }
    run.beatTimer = setInterval(() => { void this.send(run); }, BOT_BEAT_INTERVAL_MS);
    run.beatTimer.unref?.();
    void this.send(run);
    if (run.options.userId) {
      run.userTimer = setInterval(() => { void this.read(run); }, USER_BEAT_INTERVAL_MS);
      run.userTimer.unref?.();
      void this.read(run);
    }
  }

  stop(): void {
    const run = this.run;
    this.run = undefined;
    if (!run) return;
    clearInterval(run.beatTimer);
    clearInterval(run.userTimer);
    run.detachAbort?.();
    run.controller.abort();
  }

  private async send(run: HeartbeatRun): Promise<void> {
    if (this.run !== run || run.sending) return;
    run.sending = true;
    try {
      const code = await beat({
        baseUrl: run.options.baseUrl, token: run.options.token, abortSignal: run.controller.signal,
      });
      if (code !== 0) throw new Error(`beat failed: errcode=${code}`);
    } catch (error) {
      if (this.run === run) logger.debug(`bot heartbeat failed: ${String(error)}`);
    } finally {
      run.sending = false;
    }
  }

  private async read(run: HeartbeatRun): Promise<void> {
    if (this.run !== run || run.reading || !run.options.userId) return;
    run.reading = true;
    try {
      const lastBeatAt = await getLastBeat({
        baseUrl: run.options.baseUrl, token: run.options.token,
        body: { id: run.options.userId }, abortSignal: run.controller.signal,
      });
      if (this.run === run) run.lastBeatAt = lastBeatAt;
    } catch (error) {
      // Retain the last successful server timestamp, allowing it to age naturally.
      if (this.run === run) logger.debug(`user heartbeat lookup failed: ${String(error)}`);
    } finally {
      run.reading = false;
    }
  }
}
