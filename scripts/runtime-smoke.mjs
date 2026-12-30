/** Actual Node/Bun sockets. TLS keys are generated in memory by test fixtures. */
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { memoryTls, startNetworkProxy, startNetworkTarget } from "../test/fixtures/network.ts";
import { buildConfig } from "../dist/core/config.js";
import { currentScope, withScope } from "../dist/core/context.js";
import { createRouter } from "../dist/core/router.js";
import { resolveRoute } from "../dist/core/resolve.js";
import { NativeWebSocketBridge } from "../dist/core/websocket.js";
import { NodeHttpBridge } from "../dist/core/node-http.js";
import { ScopedFetchBridge } from "../dist/core/fetch.js";
import { ProxyStats } from "../dist/core/stats.js";

// Bun's bare undici specifier is a stub, so load the packaged entry explicitly.
const require = createRequire(import.meta.url);
const entry = join(dirname(require.resolve("undici/package.json")), "index.js");
const loaded = await import(pathToFileURL(entry).href);
const undici = loaded.default ?? loaded;
const tls = await memoryTls();
const target = await startNetworkTarget();
const secure = await startNetworkTarget(tls);
const a = await startNetworkProxy();
const b = await startNetworkProxy();
const encryptedProxy = await startNetworkProxy(tls);
const stats = new ProxyStats();
const previous = undici.getGlobalDispatcher();
const nativeWebSocket = globalThis.WebSocket;
if (!process.versions.bun) globalThis.WebSocket = undici.WebSocket;
const baseline = new undici.Agent();
class TrustedAgent extends undici.Agent {
  constructor(options) {
    super({
      ...options,
      connect: typeof options.connect === "function" ? options.connect : { ca: tls.cert },
    });
  }
}
class TrustedProxyAgent extends undici.ProxyAgent {
  constructor(options) {
    super({ ...options, requestTls: { ca: tls.cert }, proxyTls: { ca: tls.cert } });
  }
}
function scope(provider, proxy, direct = false) {
  return {
    provider,
    operation: "chat",
    generation: 1,
    observations: new Set(),
    policy: {
      config: buildConfig([
        {
          label: "smoke",
          raw: {
            loopbackAlwaysDirect: false,
            nodeHttp: true,
            providers: { [provider]: direct ? "direct" : { mode: "proxy", proxy } },
          },
        },
      ]).config,
      hostToProviders: new Map(),
      provider,
      operation: "chat",
    },
  };
}
const router = createRouter({
  undici: { ...undici, Agent: TrustedAgent, ProxyAgent: TrustedProxyAgent },
  inherit: baseline,
  stats,
  resolveRoute: (host) => resolveRoute(host, currentScope().policy),
});
undici.setGlobalDispatcher(router.dispatcher);
const sockets = new NativeWebSocketBridge(stats);
sockets.ensure(undici.WebSocket);
const nodeHttp = new NodeHttpBridge(stats);
nodeHttp.ensure();
const scopedFetch = new ScopedFetchBridge(
  () => ({ fetch: undici.fetch, dispatcher: router.dispatcher, Request: undici.Request }),
  stats,
);
scopedFetch.ensure();
async function ws(url, proxy, direct = false) {
  await withScope(
    scope("ws", proxy, direct),
    () =>
      new Promise((resolve, reject) => {
        const socket = new globalThis.WebSocket(
          url,
          process.versions.bun ? { tls: { ca: tls.cert } } : undefined,
        );
        const timer = setTimeout(() => {
          socket.close();
          reject(new Error("WebSocket smoke timeout"));
        }, 5000);
        socket.addEventListener(
          "open",
          () => {
            clearTimeout(timer);
            socket.close();
            resolve();
          },
          { once: true },
        );
        socket.addEventListener(
          "error",
          () => {
            clearTimeout(timer);
            reject(new Error("WebSocket smoke failed"));
          },
          { once: true },
        );
      }),
  );
}
try {
  const values = await Promise.all(
    [scope("a", a.url), scope("b", b.url)].map((entry) =>
      withScope(entry, async () => (await undici.fetch(target.url + "/sse")).text()),
    ),
  );
  assert.deepEqual(values, ["data: first\n\ndata: last\n\n", "data: first\n\ndata: last\n\n"]);
  assert.equal(a.connects.length, 1);
  assert.equal(b.connects.length, 1);
  assert.equal(
    await withScope(scope("tls", encryptedProxy.url), async () => (await undici.fetch(secure.url)).text()),
    "ok",
  );
  assert.equal(encryptedProxy.connects.length, 1);
  await withScope(scope("native-fetch", a.url), async () => {
    const request = new Request(target.url + "/echo-body", { method: "POST", body: "foreign Request body" });
    assert.equal(await (await fetch(request)).text(), "foreign Request body");
    assert.equal(request.bodyUsed, true);
    const multipart = new FormData();
    multipart.append("test", "multipart body");
    assert.ok(
      (await (await fetch(target.url + "/echo-body", { method: "POST", body: multipart })).text()).includes(
        "multipart body",
      ),
    );
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stream body"));
        controller.close();
      },
    });
    assert.equal(
      await (await fetch(target.url + "/echo-body", { method: "POST", body })).text(),
      "stream body",
    );
  });
  await ws(target.wsUrl, a.url);
  await ws(secure.wsUrl, b.url);
  const beforeDirect = a.connects.length;
  const ambient = Object.fromEntries(
    [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "http_proxy",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ].map((key) => [key, process.env[key]]),
  );
  try {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"])
      process.env[key] = "http://127.0.0.1:1";
    process.env.NO_PROXY = process.env.no_proxy = ",";
    await ws(target.wsUrl, a.url, true);
  } finally {
    for (const [key, value] of Object.entries(ambient)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
  assert.equal(a.connects.length, beforeDirect);
  assert.equal(target.upgrades.length, 2);
  assert.equal(secure.upgrades.length, 1);
  await withScope(
    scope("sdk", b.url),
    () =>
      new Promise((resolve, reject) => {
        http
          .get(target.url + "/sdk", (response) => {
            response.resume();
            response.on("end", resolve);
          })
          .on("error", reject);
      }),
  );
  assert.deepEqual(b.forwards, ["/sdk"]);
  process.stdout.write(
    `runtime smoke passed: ${process.versions.bun ? `Bun ${process.versions.bun} (native WebSocket)` : `Node ${process.version} (undici WebSocket)`}; concurrent proxy isolation, SSE, HTTPS proxy/target, WS/WSS, scoped SDK HTTP and native Request/FormData/stream fetch\n`,
  );
} finally {
  sockets.uninstall();
  scopedFetch.uninstall();
  nodeHttp.uninstall();
  globalThis.WebSocket = nativeWebSocket;
  if (previous) undici.setGlobalDispatcher(previous);
  await router.destroy();
  await baseline.destroy();
  await Promise.all([target.close(), secure.close(), a.close(), b.close(), encryptedProxy.close()]);
}
