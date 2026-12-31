import { expect, it, vi } from "vitest";
import { sendFileMessageHermitKit, sendImageMessageHermitKit, sendVideoMessageHermitKit } from "../src/messaging/send.js";
import type { SendMessageReq } from "../src/api/types.js";

it("routes media and each separate caption to the triggering group", async () => {
  const messages: SendMessageReq[] = [];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/sendmessage")) messages.push(JSON.parse(String(init?.body)));
    return Response.json({ ret: 0, message_id: 123 });
  });
  try {
    const params = {
      to: "member", text: "caption", sessionId: "session",
      opts: { baseUrl: "https://example.invalid", token: "fixture", groupId: "00042", contextToken: "one-turn" },
      uploaded: { filekey: "key", downloadEncryptedQueryParam: "fixture", aeskey: "00".repeat(16), fileSize: 10, fileSizeCiphertext: 16 },
    };
    await sendImageMessageHermitKit(params);
    await sendVideoMessageHermitKit(params);
    await sendFileMessageHermitKit({ ...params, fileName: "fixture.txt" });
    expect(messages).toHaveLength(6);
    for (const { msg } of messages) {
      expect(msg).toMatchObject({ to_user_id: "member", session_id: "session", group_id: "00042", context_token: "one-turn" });
    }
  } finally {
    fetch.mockRestore();
  }
});
