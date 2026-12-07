import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { setImmediate } from "node:timers/promises";
import type { Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apiGetFetch, apiPostFetch } from "../src/api/api.js";

type Backend = "appsvr" | "clawbridge" | "other";
interface Reply { connectionId: number; backend: Backend }

describe("HTTP connection pool isolation", () => {
  let server: Server;
  let baseUrl: string;
  const connections = new Map<Socket, Reply>();
  const usedConnections = { appsvr: new Set<number>(), clawbridge: new Set<number>() };

  beforeAll(async () => {
    // Model a gateway that associates a backend with the first request on a connection.
    server = createServer(async (request, response) => {
      const backend: Backend = request.url?.startsWith("/ilink/ilinkapp/weclaw/") ? "appsvr"
        : request.url?.startsWith("/ilink/clawbridge/") ? "clawbridge" : "other";
      let connection = connections.get(request.socket);
      if (!connection) {
        connection = { connectionId: connections.size + 1, backend };
        connections.set(request.socket, connection);
      }
      for await (const _chunk of request) { /* consume the request before replying */ }
      response.setHeader("Content-Type", "application/json");
      response.statusCode = connection.backend === backend ? 200 : 404;
      response.end(JSON.stringify(connection));
    });
    server.keepAliveTimeout = 60_000;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing HTTP server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });

  it("separates backends on the same origin while reusing connections across GET and POST", async () => {
    for (let round = 0; round < 3; round += 1) {
      for (const method of ["POST", "GET"] as const) {
        for (const backend of ["appsvr", "clawbridge"] as const) {
          const endpoint = backend === "appsvr" ? "/ilink/ilinkapp/weclaw/mini/WeClawGetLastBeat"
            : "/ilink/clawbridge/getconfig";
          const raw = method === "POST"
            ? await apiPostFetch({ baseUrl, endpoint, body: "{}", label: backend })
            : await apiGetFetch({ baseUrl, endpoint, label: backend });
          const reply = JSON.parse(raw) as Reply;
          expect(reply.backend).toBe(backend);
          usedConnections[backend].add(reply.connectionId);
          // Let fetch return the consumed connection to its pool before the next request.
          await setImmediate();
        }
      }
    }
    expect(usedConnections.appsvr.size).toBe(1);
    expect(usedConnections.clawbridge.size).toBe(1);
    expect([...usedConnections.appsvr]).not.toEqual([...usedConnections.clawbridge]);
  });

  it("leaves QR login and the application's global fetch pool separate from both backends", async () => {
    const qr = JSON.parse(await apiGetFetch({
      baseUrl, endpoint: "/ilink/bot/get_qrcode_status", label: "qr",
    })) as Reply;
    await setImmediate();
    const response = await fetch(`${baseUrl}/ilink/bot/other`);
    const other = await response.json() as Reply;
    expect(response.status).toBe(200);
    expect(qr.backend).toBe("other");
    expect(other.connectionId).toBe(qr.connectionId);
    expect(usedConnections.appsvr.has(qr.connectionId)).toBe(false);
    expect(usedConnections.clawbridge.has(qr.connectionId)).toBe(false);
  });
});
