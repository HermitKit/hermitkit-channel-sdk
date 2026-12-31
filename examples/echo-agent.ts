import { createHermitKitClient } from "@hermitkit/hermitkit-channel-sdk";
import { randomUUID } from "node:crypto";

const client = createHermitKitClient({
  stateDir: process.env.HERMITKIT_STATE_DIR,
  botAgent: "ExampleAgent/0.1.0",
});

const now = new Date();
console.log(now.toLocaleString());

if (!client.configured) {
  console.log("[HermitKit] 未找到登录态，正在获取小程序登录二维码……");
  await client.login({ source: "echo", verbose: true });
  console.log(`[HermitKit] 登录成功：${client.accountId}`);
} else {
  console.log(`[HermitKit] 使用已保存的登录态：${client.accountId}`);
}

let lastReportedError: string | undefined;
const STREAM_CHARACTER_DELAY_MS = 250;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

await client.start({
  onMessage: async (message) => {
    const now = new Date();
    console.log(now.toLocaleString());
    await client.sendText(message.from, "got it", {
      groupId: message.groupId,
      contextToken: message.contextToken,
      sessionId: message.sessionId,
    });
    const stream = await client.createStream(message.from, {
      groupId: message.groupId,
      contextToken: message.contextToken,
      sessionId: message.sessionId,
      buffered: true,
    });
    try {
      const answer = `收到：${message.text ?? "[媒体消息]"}`;
      console.log(`[HermitKit] 发送回复：${answer}`);
      const characters = Array.from(answer);
      let snapshot = "";
      for (let index = 0; index < characters.length; index += 1) {
        snapshot += characters[index];
        const isLastCharacter = index === characters.length - 1;
        await stream.sendThinking(snapshot, { end: isLastCharacter });
        if (!isLastCharacter) await delay(STREAM_CHARACTER_DELAY_MS);
      }

      const toolCallId = `echo-${randomUUID()}`;
      await stream.sendToolCallStart({
        toolName: "echo",
        toolCallId,
        args: { text: message.text ?? "[媒体消息]" },
      });
      await delay(500);
      await stream.sendToolCallResult({
        toolCallId,
        result: { echoed: answer },
      });

      await stream.sendResult(answer, { end: true });
      await stream.end();
      if (message.sessionId) {
        client.completeTurn(message.from, { sessionId: message.sessionId });
      }
    } catch (error) {
      await stream.abort(String(error));
    }
  },
  onStatus: (status) => {
    if (status.lastError && status.lastError !== lastReportedError) {
      lastReportedError = status.lastError;
      console.error(`[HermitKit] 监听异常，将自动重试：${status.lastError}`);
    } else if (status.lastError === null) {
      lastReportedError = undefined;
    }
  },
  onError: (error) => console.error("HermitKit monitor failed", error),
});

console.log("[HermitKit] 消息监听已启动；现在可以在 HermitKit 小程序中向该 Agent 发消息。按 Ctrl+C 退出。");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.log(`\n[HermitKit] 收到 ${signal}，正在停止……`);
    void client.stop().finally(() => process.exit(0));
  });
}
