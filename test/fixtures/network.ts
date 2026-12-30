import http from "node:http";
import https from "node:https";
import net from "node:net";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { generate } from "selfsigned";
import { WebSocketServer } from "ws";

export interface MemoryTls {
  key: string;
  cert: string;
}

/** Test-only certificate. No credential files, trust-store changes or TLS bypass. */
export async function memoryTls(): Promise<MemoryTls> {
  const pem = await generate([{ name: "commonName", value: "localhost" }], {
    algorithm: "sha256",
    keySize: 2048,
    notBeforeDate: new Date(Date.now() - 60_000),
    extensions: [
      { name: "basicConstraints", cA: true },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true, keyCertSign: true },
      {
        name: "subjectAltName",
        altNames: [
          { type: 2, value: "localhost" },
          { type: 7, ip: "127.0.0.1" },
        ],
      },
    ],
  });
  return { key: pem.private, cert: pem.cert };
}

export interface NetworkTarget {
  url: string;
  wsUrl: string;
  requests: string[];
  upgrades: string[];
  close(): Promise<void>;
}

export async function startNetworkTarget(tls?: MemoryTls): Promise<NetworkTarget> {
  const requests: string[] = [];
  const upgrades: string[] = [];
  const sockets = new Set<net.Socket>();
  const listener: http.RequestListener = (request, response) => {
    request.resume();
    requests.push(request.url ?? "");
    if (request.url === "/echo-body") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on("end", () => {
        response.end(Buffer.concat(chunks));
      });
    } else if (request.url?.includes("converse-stream")) {
      response.writeHead(400, {
        "content-type": "application/json",
        "x-amzn-errortype": "ValidationException",
      });
      response.end(JSON.stringify({ message: "local Bedrock probe" }));
    } else if (request.url === "/sse") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      setTimeout(() => response.end("data: last\n\n"), 5);
    } else if (request.url === "/v1/chat/completions") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: { role: "assistant", content: "proxy smoke ok" }, finish_reason: null }] })}\n\n`,
      );
      response.end(
        `data: ${JSON.stringify({ id: "local", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    } else {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    }
  };
  const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const ws = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    upgrades.push(request.url ?? "");
    ws.handleUpgrade(request, socket, head, (client) => {
      ws.emit("connection", client, request);
    });
  });
  ws.on("connection", (client) => {
    client.on("message", (data) => {
      client.send(data);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${tls ? "https" : "http"}://127.0.0.1:${port}`,
    wsUrl: `${tls ? "wss" : "ws"}://127.0.0.1:${port}/socket`,
    requests,
    upgrades,
    async close() {
      for (const client of ws.clients) client.terminate();
      for (const socket of sockets) socket.destroy();
      ws.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

export interface NetworkProxy {
  url: string;
  connects: string[];
  forwards: string[];
  close(): Promise<void>;
}

export async function startNetworkProxy(tls?: MemoryTls, auth?: string): Promise<NetworkProxy> {
  const connects: string[] = [];
  const forwards: string[] = [];
  const sockets = new Set<net.Socket>();
  const authenticated = (request: http.IncomingMessage): boolean =>
    !auth || request.headers["proxy-authorization"] === `Basic ${Buffer.from(auth).toString("base64")}`;
  const listener: http.RequestListener = (request, response) => {
    if (!authenticated(request)) {
      response.writeHead(407);
      response.end();
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "");
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    forwards.push(url.pathname);
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    const outgoing = http.request(url, { method: request.method, headers }, (incoming) => {
      response.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(response);
    });
    outgoing.on("error", () => response.destroy());
    request.pipe(outgoing);
  };
  const server = tls ? https.createServer(tls, listener) : http.createServer(listener);
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (request, downstream, head) => {
    if (!authenticated(request)) {
      downstream.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const destination = new URL(`http://${request.url ?? ""}`);
    connects.push(request.url ?? "");
    const upstream = net.connect(
      Number(destination.port),
      destination.hostname.replace(/^\[|\]$/g, ""),
      () => {
        downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(downstream);
        downstream.pipe(upstream);
      },
    );
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `${tls ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connects,
    forwards,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
