import { describe, expect, it, vi } from "vitest";
import { startNonBlockingListener } from "../examples/nonblocking-listener.js";
import type { HermitKitClientListeners, InboundMessage } from "../src/client.js";

function harness() {
  let listeners: HermitKitClientListeners = {};
  const client = {
    start: vi.fn(async (value?: HermitKitClientListeners) => { listeners = value ?? {}; }),
    stop: vi.fn(async () => {}),
  };
  return { client, dispatch: (message: InboundMessage) => listeners.onMessage?.(message) };
}

function message(localSessionId: string, text: string): InboundMessage {
  return { from: "user", localSessionId, sessionId: `protocol-${localSessionId}`, text, media: [], raw: {} };
}

describe("nonblocking agent listener example", () => {
  it("returns immediately, queues the same session and lets another session run", async () => {
    const fake = harness();
    const events: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const stop = await startNonBlockingListener(fake.client, async (input) => {
      events.push(input.text!);
      if (input.text === "first") await blocked;
    });

    expect(fake.dispatch(message("a", "first"))).toBeUndefined();
    await vi.waitFor(() => expect(events).toEqual(["first"]));
    expect(fake.dispatch(message("a", "second"))).toBeUndefined();
    expect(fake.dispatch(message("b", "other-session"))).toBeUndefined();
    await vi.waitFor(() => expect(events).toContain("other-session"));
    expect(events).not.toContain("second");
    release();
    await vi.waitFor(() => expect(events).toContain("second"));
    await stop();
    expect(fake.client.stop).toHaveBeenCalledOnce();
  });

  it("cancels the active task, skips queued work and makes stop idempotent", async () => {
    const fake = harness();
    const run = vi.fn(async (_input: InboundMessage, signal: AbortSignal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    const stop = await startNonBlockingListener(fake.client, run);
    fake.dispatch(message("a", "active"));
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    fake.dispatch(message("a", "queued"));
    const firstStop = stop();
    expect(stop()).toBe(firstStop);
    await firstStop;
    fake.dispatch(message("a", "after-stop"));
    expect(run).toHaveBeenCalledOnce();
    expect(fake.client.stop).toHaveBeenCalledOnce();
  });
});
