import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
}));

vi.mock("../src/api/api.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/api/api.js")>(),
  apiPostFetch: mocks.post,
  apiGetFetch: mocks.get,
}));

vi.mock("../src/auth/accounts.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/auth/accounts.js")>(),
  listIndexedHermitKitAccountIds: () => [],
  loadHermitKitAccount: () => null,
}));

import { startHermitKitLoginWithQr, waitForHermitKitLogin } from "../src/auth/login-qr.js";

describe("QR login host callbacks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue(JSON.stringify({
      qrcode: "qr-token",
      qrcode_img_content: "https://clawbridge.example.invalid/bind?qrcode=qr-token",
    }));
  });

  it("uses a host callback for pairing codes instead of requiring stdin", async () => {
    mocks.get
      .mockResolvedValueOnce(JSON.stringify({ status: "need_verifycode" }))
      .mockResolvedValueOnce(JSON.stringify({
        status: "confirmed",
        bot_token: "bot-token",
        ilink_bot_id: "bot@im.bot",
        ilink_user_id: "user@im.wechat",
        baseurl: "https://weclaw.weixin.qq.com",
      }));
    const onVerifyCode = vi.fn(async () => "123456");
    const statuses: string[] = [];
    const start = await startHermitKitLoginWithQr({
      apiBaseUrl: "https://hermitkit.weixin.qq.com",
      force: true,
    });

    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://weclaw.weixin.qq.com", timeoutMs: 15_000,
    }));
    expect(start.qrcodeUrl).toBe("https://weclaw.example.invalid/bind?qrcode=qr-token");
    expect(start.message).toContain("HermitKit 小程序");

    const result = await waitForHermitKitLogin({
      sessionKey: start.sessionKey,
      apiBaseUrl: "https://hermitkit.weixin.qq.com",
      onVerifyCode,
      onStatus: (status) => statuses.push(status),
    });

    expect(onVerifyCode).toHaveBeenCalledOnce();
    expect(mocks.get.mock.calls.every(([request]) => request.baseUrl === "https://hermitkit.weixin.qq.com")).toBe(true);
    expect(mocks.get.mock.calls[1][0].endpoint).toContain("verify_code=123456");
    expect(statuses).toEqual(["need_verifycode", "confirmed"]);
    expect(result).toEqual(expect.objectContaining({
      connected: true,
      botToken: "bot-token",
      accountId: "bot@im.bot",
      baseUrl: "https://hermitkit.weixin.qq.com",
      message: expect.stringContaining("HermitKit 小程序"),
    }));
  });

  it("adds multisession=1 to the QR URL when requested", async () => {
    const start = await startHermitKitLoginWithQr({
      apiBaseUrl: "https://hermitkit.weixin.qq.com",
      force: true,
      multisession: true,
    });

    expect(start.qrcodeUrl).toBe("https://weclaw.example.invalid/bind?qrcode=qr-token&multisession=1");
  });

  it("adds the trimmed agent source alongside multisession", async () => {
    const start = await startHermitKitLoginWithQr({
      apiBaseUrl: "https://hermitkit.weixin.qq.com", force: true, multisession: true, source: " dsh ",
    });
    expect(start.qrcodeUrl).toBe("https://weclaw.example.invalid/bind?qrcode=qr-token&multisession=1&source=dsh");
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({
      endpoint: "/ilink/bot/get_bot_qrcode?bot_type=3",
      body: JSON.stringify({ local_token_list: [] }),
    }));
  });

  it.each([
    ["https://example.invalid/bind", "https://example.invalid/bind?source=dsh"],
    ["https://example.invalid/bind?", "https://example.invalid/bind?source=dsh"],
    ["https://example.invalid/bind?qr=1&", "https://example.invalid/bind?qr=1&source=dsh"],
    ["https://example.invalid/bind?source=old&qr=1#fragment", "https://example.invalid/bind?source=dsh&qr=1#fragment"],
    ["https://example.invalid/bind#fragment?source=old", "https://example.invalid/bind?source=dsh#fragment?source=old"],
  ])("preserves the QR URL structure when adding source to %s", async (url, expected) => {
    mocks.post.mockResolvedValueOnce(JSON.stringify({ qrcode: "qr-token", qrcode_img_content: url }));
    const start = await startHermitKitLoginWithQr({ apiBaseUrl: "https://hermitkit.weixin.qq.com", force: true, source: "dsh" });
    expect(start.qrcodeUrl).toBe(expected);
  });

  it("encodes source without rewriting existing query values or the fragment", async () => {
    mocks.post.mockResolvedValueOnce(JSON.stringify({
      qrcode: "qr-token", qrcode_img_content: "https://example.invalid/bind?qrcode=qr%2F+token#fragment",
    }));
    const source = "agent /中文?x=1&z=2#";
    const start = await startHermitKitLoginWithQr({ apiBaseUrl: "https://hermitkit.weixin.qq.com", force: true, source });
    expect(start.qrcodeUrl).toBe(`https://example.invalid/bind?qrcode=qr%2F+token&source=${encodeURIComponent(source)}#fragment`);
    expect(new URL(start.qrcodeUrl!).searchParams.get("source")).toBe(source);
  });

  it("does not append a blank source", async () => {
    const start = await startHermitKitLoginWithQr({ apiBaseUrl: "https://hermitkit.weixin.qq.com", force: true, source: "  " });
    expect(start.qrcodeUrl).toBe("https://weclaw.example.invalid/bind?qrcode=qr-token");
  });

  it("only reuses a cached QR for the same normalized source", async () => {
    const opts = { apiBaseUrl: "https://hermitkit.weixin.qq.com", accountId: "source-cache-test", multisession: true };
    const first = await startHermitKitLoginWithQr({ ...opts, force: true, source: "dsh" });
    expect(await startHermitKitLoginWithQr({ ...opts, source: " dsh " })).toMatchObject({ qrcodeUrl: first.qrcodeUrl });
    expect(mocks.post).toHaveBeenCalledOnce();
    const changed = await startHermitKitLoginWithQr({ ...opts, source: "codex" });
    expect(new URL(changed.qrcodeUrl!).searchParams.get("source")).toBe("codex");
    expect(mocks.post).toHaveBeenCalledTimes(2);
    const removed = await startHermitKitLoginWithQr(opts);
    expect(new URL(removed.qrcodeUrl!).searchParams.has("source")).toBe(false);
    expect(mocks.post).toHaveBeenCalledTimes(3);
  });

  it.each(["expired", "verify_code_blocked"])("preserves source when refreshing a QR after %s", async (status) => {
    mocks.post.mockResolvedValueOnce(JSON.stringify({
      qrcode: "first-token", qrcode_img_content: "https://example.invalid/bind?qrcode=first-token",
    })).mockResolvedValueOnce(JSON.stringify({
      qrcode: "refreshed-token", qrcode_img_content: "https://example.invalid/bind?qrcode=refreshed-token",
    }));
    mocks.get.mockResolvedValueOnce(JSON.stringify({ status }));
    const abort = new AbortController();
    const onQrCode = vi.fn(() => { abort.abort(); });
    const start = await startHermitKitLoginWithQr({
      apiBaseUrl: "https://hermitkit.weixin.qq.com", force: true, multisession: true, source: "dsh",
    });
    await waitForHermitKitLogin({
      sessionKey: start.sessionKey, apiBaseUrl: "https://hermitkit.weixin.qq.com", abortSignal: abort.signal, onQrCode,
    });
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.post.mock.calls.every(([request]) => request.baseUrl === "https://weclaw.weixin.qq.com")).toBe(true);
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: "https://hermitkit.weixin.qq.com",
      endpoint: "/ilink/bot/get_qrcode_status?qrcode=first-token",
    }));
    expect(onQrCode).toHaveBeenCalledExactlyOnceWith("https://example.invalid/bind?qrcode=refreshed-token&multisession=1&source=dsh");
  });
});
