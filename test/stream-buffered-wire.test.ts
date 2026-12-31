import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";

import { closeStreamConnections } from "../src/api/api.js";
import type { SendMessageReq, SyncStreamReq } from "../src/api/types.js";
import { createHermitKitClient } from "../src/client.js";
import { configureStateDir } from "../src/storage/state-dir.js";

it("delivers buffered text over real HTTP/WS with batched, contiguous pieces and final persistence", async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermitkit-buffered-wire-"));
  const messages: SendMessageReq[] = [];
  const batches: SyncStreamReq[] = [];
  const ids = new Map<string, number>();
  let active = 0, maxActive = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    res.setHeader("Content-Type", "application/json");
    if (req.url?.endsWith("genmessageidwithcliid")) {
      if (!ids.has(body.client_id)) ids.set(body.client_id, 100 + ids.size);
      res.end(JSON.stringify({ ret: 0, message_id: ids.get(body.client_id) }));
    } else if (req.url?.endsWith("sendmessage")) {
      messages.push(body);
      res.end(JSON.stringify({ ret: 0 }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", socket => {
    socket.on("message", raw => {
      const envelope = JSON.parse(raw.toString());
      const reply = (content: object) => socket.send(JSON.stringify({
        seq: envelope.seq, http: { statusCode: 200 }, content: JSON.stringify(content),
      }));
      if (envelope.http.path.endsWith("web_init_stream")) {
        reply({ base_response: { ret: 0 }, stream_ticket: "local-stream-ticket" });
        return;
      }
      batches.push(JSON.parse(envelope.content));
      active++;
      maxActive = Math.max(active, maxActive);
      // Keep a request in flight long enough for subsequent model updates to
      // accumulate. Exercise the actual WS envelopes, not a mocked sender.
      setTimeout(() => {
        active--;
        reply({ base_response: { ret: 0 } });
      }, 30);
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const accountId = `buffered-wire-${address.port}`;
  try {
    const client = createHermitKitClient({ accountId, token: "local-test-token", baseUrl, stateDir });
    const stream = await client.createStream("local-user", {
      buffered: true, sessionId: "local-session", groupId: "group-a", contextToken: "local-context", contextClearDelayMs: 1000,
    });
    let text = "";
    for (let i = 0; i < 60; i++) {
      text += "😀中文test";
      await stream.sendResult(text);
    }
    text += "tail";
    await stream.sendResult(text);
    const attached = await client.sendText("local-user", "attached message", {
      sessionId: "local-session", groupId: "group-a", contextToken: "local-context",
    });
    await stream.end();

    const data = batches.filter(batch => !batch.end_up_piece_seq);
    const pieces = data.flatMap(batch => batch.up_piece_list ?? []);
    const decoded = pieces.map(piece => JSON.parse(Buffer.from(piece.piece_data!, "base64").toString()));
    expect(maxActive).toBe(1);
    expect(data.some(batch => batch.up_piece_list!.length > 1)).toBe(true);
    expect(data.every(batch => batch.up_piece_list!.length <= 10)).toBe(true);
    const managed = decoded.filter(piece => piece.client_id === decoded[0].client_id);
    expect(managed.filter(piece => piece.phase !== "end").every(piece => Array.from(piece.delta).length <= 40)).toBe(true);
    expect(managed.map(piece => piece.delta ?? "").join("")).toBe(text);
    expect(managed.at(-1)).toMatchObject({ phase: "end", full: text });
    expect(decoded.slice(-2).map(piece => piece.client_id)).toEqual([attached.messageId, attached.messageId]);
    const seqs = batches.flatMap(batch => batch.up_piece_list!.map(piece => piece.piece_seq));
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(batches.at(-1)?.end_up_piece_seq).toBe(seqs.length);

    const final = messages.filter(message => message.msg?.item_list?.some(item => item.type === 1));
    expect(final).toHaveLength(2);
    expect(final[0].msg).toMatchObject({
      session_id: "local-session", client_id: decoded[0].client_id, message_id: decoded[0].message_id,
      item_list: [{ type: 1, text_item: { text } }],
    });
    expect(new Set(managed.map(piece => piece.message_id)).size).toBe(1);

    // A late HTTP message can still attach to the root during the configured
    // context grace period, without reopening the ended WebSocket stream.
    const batchCount = batches.length;
    await client.sendText("local-user", "late message", { sessionId: "local-session", groupId: "group-a", contextToken: "local-context" });
    expect(batches).toHaveLength(batchCount);
    expect(messages.filter(message => message.msg?.item_list?.some(item => item.type === 1))).toHaveLength(3);
    for (const { msg } of messages) {
      expect(msg).toMatchObject({ group_id: "group-a", context_token: "local-context" });
    }
    await client.sendText("local-user", "other group", { sessionId: "local-session", groupId: "group-b" });
    expect(messages.at(-1)?.msg?.group_id).toBe("group-b");
    expect(messages.at(-1)?.msg).not.toHaveProperty("root_id");
    expect(messages.at(-1)?.msg).not.toHaveProperty("context_token");
    await client.sendText("local-user", "direct", { sessionId: "local-session" });
    for (const name of ["group_id", "context_token", "root_id"]) {
      expect(messages.at(-1)?.msg).not.toHaveProperty(name);
    }
  } finally {
    closeStreamConnections({ baseUrl, accountId });
    for (const socket of websocket.clients) socket.terminate();
    await new Promise<void>(resolve => websocket.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    configureStateDir(undefined);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
