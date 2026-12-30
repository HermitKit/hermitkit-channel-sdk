import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  apiGetFetch, apiPostFetch, buildImportHistoryMsgsRequest, closeStreamConnections, initStream, syncStream,
} from "../src/api/api.js";
import { createHermitKitClient } from "../src/client.js";
import { configureRuntimeDefaults } from "../src/auth/accounts.js";
import { uploadBufferToCdn } from "../src/cdn/cdn-upload.js";
import { downloadPlainCdnBuffer } from "../src/cdn/pic-decrypt.js";
import { downloadRemoteImageToTemp } from "../src/cdn/upload.js";

describe("GROUP_KEY routing on the wire", () => {
  let server: Server;
  let websocket: WebSocketServer;
  let baseUrl: string;
  const requests: { kind: string; path: string; headers: IncomingHttpHeaders | Record<string, string> }[] = [];

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      for await (const _chunk of request) { /* consume request bodies before replying */ }
      requests.push({ kind: "HTTP", path: request.url!, headers: request.headers });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/cdn-upload") response.setHeader("x-encrypted-param", "download-param");
      if (request.url === "/ilink/clawbridge/genmessageidwithcliid") {
        response.end('{"ret":0,"message_id":123}');
      } else {
        response.end('{"ret":0,"errcode":0}');
      }
    });
    websocket = new WebSocketServer({ server });
    websocket.on("connection", (socket, request) => {
      requests.push({ kind: "upgrade", path: request.url!, headers: request.headers });
      socket.on("message", (raw) => {
        const envelope = JSON.parse(raw.toString());
        requests.push({ kind: "stream", path: envelope.http.path, headers: envelope.http.header });
        socket.send(JSON.stringify({
          seq: envelope.seq,
          http: { statusCode: 200 },
          content: JSON.stringify({ base_response: { ret: 0 }, stream_ticket: "local-ticket" }),
        }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  beforeEach(() => {
    requests.length = 0;
    vi.stubEnv("GROUP_KEY", undefined);
  });

  afterEach(() => {
    closeStreamConnections({ baseUrl });
    configureRuntimeDefaults(undefined);
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    for (const socket of websocket.clients) socket.terminate();
    await new Promise<void>(resolve => websocket.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });

  it.each([undefined, "", "   "])("preserves the configured route when GROUP_KEY is %s", async groupKey => {
    vi.stubEnv("GROUP_KEY", groupKey);
    configureRuntimeDefaults({ routeTag: "108" });
    await apiGetFetch({ baseUrl, endpoint: "/ilink/bot/get_qrcode_status", label: "qr" });
    expect(requests[0].headers.skroutetag).toBe("108");
    expect(requests[0].headers.server_group_key).toBeUndefined();
  });

  it("does not introduce routing headers when neither environment nor config specifies a route", async () => {
    configureRuntimeDefaults({ routeTag: "" });
    await apiGetFetch({ baseUrl, endpoint: "/ilink/bot/get_qrcode_status", label: "qr" });
    expect(requests[0].headers.skroutetag).toBeUndefined();
    expect(requests[0].headers.server_group_key).toBeUndefined();
  });

  it("routes ID allocation and text delivery with the original bot authorization", async () => {
    vi.stubEnv("GROUP_KEY", "41066");
    const client = createHermitKitClient({
      token: "local-token", accountId: "group-key-test", baseUrl, routeTag: 108,
    });
    const opts = { sessionId: "session", contextToken: "fixture" };
    try {
      await client.sendText("user", "reply", opts);
      expect(requests.map(r => r.path)).toEqual([
        "/ilink/clawbridge/genmessageidwithcliid", "/ilink/clawbridge/sendmessage",
      ]);
      for (const { headers } of requests) {
        expect(headers).toMatchObject({
          skroutetag: "41066", server_group_key: "41066", authorization: "Bearer local-token",
        });
      }
    } finally {
      await client.stop();
    }
  });

  it.each(["41066", " 41066 "])("routes HTTP, WS and media requests using GROUP_KEY=%s", async groupKey => {
    vi.stubEnv("GROUP_KEY", groupKey);
    configureRuntimeDefaults({ routeTag: "108" });
    const options = { baseUrl, token: "local-token", accountId: "group-key-test" };

    await apiGetFetch({ baseUrl, endpoint: "/ilink/bot/get_qrcode_status", label: "qr" });
    for (const endpoint of [
      "/ilink/bot/get_bot_qrcode",
      "/ilink/clawbridge/getconfig",
      "/ilink/ilinkapp/weclaw/mini/WeClawBeat",
    ]) {
      await apiPostFetch({ ...options, endpoint, body: "{}", label: "routing" });
    }
    await expect(uploadBufferToCdn({
      buf: Buffer.from("media"), aeskey: Buffer.alloc(16), filekey: "file", cdnBaseUrl: baseUrl,
      uploadFullUrl: `${baseUrl}/cdn-upload`, label: "upload",
    })).resolves.toEqual({ downloadParam: "download-param" });
    await downloadPlainCdnBuffer("", baseUrl, "download", `${baseUrl}/cdn-download`);
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "hermitkit-group-key-"));
    try {
      await downloadRemoteImageToTemp(`${baseUrl}/remote-media`, tempDir);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
    await initStream({ ...options, body: { client_stream_id: "routing-stream" } });
    await syncStream({ ...options, body: { client_stream_id: "routing-stream", stream_ticket: "local-ticket" } });

    expect(requests.map(request => `${request.kind} ${request.path}`)).toEqual([
      "HTTP /ilink/bot/get_qrcode_status",
      "HTTP /ilink/bot/get_bot_qrcode",
      "HTTP /ilink/clawbridge/getconfig",
      "HTTP /ilink/ilinkapp/weclaw/mini/WeClawBeat",
      "HTTP /cdn-upload", "HTTP /cdn-download", "HTTP /remote-media", "upgrade /",
      "stream /ilink/base/web_init_stream", "stream /ilink/base/web_sync_stream",
    ]);
    for (const request of requests) {
      const headers = new Headers(request.headers as Record<string, string>);
      expect(headers.get("SKRouteTag"), `${request.kind} ${request.path}`).toBe("41066");
      expect(headers.get("Server_Group_Key"), `${request.kind} ${request.path}`).toBe("41066");
    }
    expect(requests[4].headers["content-type"]).toBe("application/octet-stream");
    for (const request of requests.filter(r => r.kind === "upgrade" || r.path.startsWith("/cdn-") || r.path === "/remote-media")) {
      expect(request.headers.authorization).toBeUndefined();
    }
    const replay = buildImportHistoryMsgsRequest({ ...options, body: { session_id: "session", messages: [] } });
    expect(replay.headers).toMatchObject({
      Authorization: "Bearer local-token", SKRouteTag: "41066", Server_Group_Key: "41066",
    });
  });
});
