import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  genMessageId: vi.fn(),
  sendMessage: vi.fn(),
}));

vi.mock("../src/api/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/api.js")>();
  return {
    ...actual,
    genMessageIdWithCliId: mocks.genMessageId,
    sendMessage: mocks.sendMessage,
  };
});

import { sendMessageHermitKit } from "../src/messaging/send.js";

describe("outbound session id", () => {
  beforeEach(() => {
    mocks.genMessageId.mockResolvedValue(123n);
    mocks.sendMessage.mockResolvedValue({ ret: 0 });
    vi.clearAllMocks();
  });

  it("maps the public sessionId option to msg.session_id", async () => {
    await sendMessageHermitKit({
      to: "user-1",
      text: "hello",
      sessionId: "session-1",
      opts: {
        baseUrl: "https://example.invalid",
        token: "token",
        contextToken: "ctx",
      },
    });

    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          msg: expect.objectContaining({ session_id: "session-1" }),
        }),
      }),
    );
  });
});
