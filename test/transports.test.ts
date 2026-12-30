import http from "node:http";
import https from "node:https";
import {
  Agent,
  Dispatcher,
  ProxyAgent,
  WebSocket as UndiciWebSocket,
  fetch,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { Gaxios } from "gaxios";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";

import { buildConfig } from "../src/core/config.js";
import { currentScope, withScope, type RequestScope } from "../src/core/context.js";
import { NodeHttpBridge } from "../src/core/node-http.js";
import { probeWebSocket } from "../src/core/probe.js";
import { ProviderHooks } from "../src/core/provider-hooks.js";
import { resolveRoute } from "../src/core/resolve.js";
import { createRouter, type RouterHandle } from "../src/core/router.js";
import { prepareSdkOptions } from "../src/core/sdk.js";
import { ProxyStats } from "../src/core/stats.js";
import type { UndiciModule, Dispatcher as MinimalDispatcher } from "../src/types.js";
import {
  memoryTls,
  startNetworkProxy,
  startNetworkTarget,
  type MemoryTls,
  type NetworkProxy,
  type NetworkTarget,
} from "./fixtures/network.js";

let tls: MemoryTls;
let target: NetworkTarget;
let secure: NetworkTarget;
let a: NetworkProxy;
let b: NetworkProxy;
let secureProxy: NetworkProxy;
let previous: Dispatcher;
let router: RouterHandle | undefined;
let bridge: NodeHttpBridge | undefined;
const stats = new ProxyStats();

function scope(provider: string, proxy: string, extra: Record<string, unknown> = {}): RequestScope {
  return {
    provider,
    operation: "chat",
    generation: 1,
    policy: {
      config: buildConfig([
        {
          label: "test",
          raw: {
            loopbackAlwaysDirect: false,
            nodeHttp: true,
            providers: { [provider]: { mode: "proxy", proxy } },
            ...extra,
          },
        },
      ]).config,
      hostToProviders: new Map(),
      provider,
      operation: "chat",
    },
  };
}

function install(trust = true): void {
  class TrustedAgent extends Agent {
    constructor(options: Agent.Options) {
      super({
        ...options,
        connect: typeof options.connect === "function" ? options.connect : { ca: tls.cert },
      });
    }
  }
  class TrustedProxyAgent extends ProxyAgent {
    constructor(options: ProxyAgent.Options) {
      super({ ...options, requestTls: { ca: tls.cert }, proxyTls: { ca: tls.cert } });
    }
  }
  const module = {
    Dispatcher,
    Agent: trust ? TrustedAgent : Agent,
    ProxyAgent: trust ? TrustedProxyAgent : ProxyAgent,
    getGlobalDispatcher,
    setGlobalDispatcher,
  } as unknown as UndiciModule;
  router = createRouter({
    undici: module,
    inherit: previous as unknown as MinimalDispatcher,
    stats,
    strict: () => currentScope()?.policy.config.failureMode === "strict",
    resolveRoute: (host) =>
      resolveRoute(
        host,
        currentScope()?.policy ?? { config: buildConfig([]).config, hostToProviders: new Map() },
      ),
  });
  setGlobalDispatcher(router.dispatcher as unknown as Dispatcher);
}

beforeAll(async () => {
  tls = await memoryTls();
  target = await startNetworkTarget();
  secure = await startNetworkTarget(tls);
  a = await startNetworkProxy();
  b = await startNetworkProxy();
  secureProxy = await startNetworkProxy(tls);
  previous = getGlobalDispatcher();
});
afterEach(async () => {
  bridge?.uninstall();
  bridge = undefined;
  setGlobalDispatcher(previous);
  await router?.destroy();
  router = undefined;
  stats.reset();
  for (const proxy of [a, b, secureProxy]) {
    proxy.connects.length = 0;
    proxy.forwards.length = 0;
  }
});
afterAll(async () => {
  await Promise.all([target.close(), secure.close(), a.close(), b.close(), secureProxy.close()]);
});

function getNode(url: string, ca?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https:") ? https : http;
    client
      .get(url, ca ? { ca } : {}, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          resolve(body);
        });
        response.on("error", reject);
      })
      .on("error", reject);
  });
}

describe("real HTTP/SSE/TLS and WebSocket routing", () => {
  it("isolates simultaneous requests to the same origin through two proxies", async () => {
    install();
    const results = await Promise.all(
      [scope("a", a.url), scope("b", b.url)].map((entry) =>
        withScope(entry, async () => {
          await Promise.resolve();
          return (await fetch(target.url)).text();
        }),
      ),
    );
    expect(results).toEqual(["ok", "ok"]);
    expect(a.connects).toHaveLength(1);
    expect(b.connects).toHaveLength(1);
  });
  it("streams SSE without buffering or replacing its events", async () => {
    install();
    const response = await withScope(scope("a", a.url), () => fetch(target.url + "/sse"));
    expect(await response.text()).toBe("data: first\n\ndata: last\n\n");
    expect(a.connects).toHaveLength(1);
  });
  it("supports HTTPS targets and HTTPS CONNECT proxies with explicit test CA trust", async () => {
    install();
    expect(await withScope(scope("a", secureProxy.url), async () => (await fetch(secure.url)).text())).toBe(
      "ok",
    );
    expect(secureProxy.connects).toHaveLength(1);
  });
  it("rejects untrusted certificates instead of disabling TLS validation", async () => {
    install(false);
    await expect(withScope(scope("a", a.url), () => fetch(secure.url))).rejects.toThrow();
  });
  it("opens ws and wss through the same router", async () => {
    install();
    for (const endpoint of [target.wsUrl, secure.wsUrl]) {
      const result = await withScope(scope("a", a.url), () =>
        probeWebSocket(
          {
            provider: "a",
            baseUrl: endpoint,
            route: { kind: "proxy", url: a.url, reason: "test" },
            timeoutMs: 3000,
          },
          UndiciWebSocket as unknown as typeof WebSocket,
        ),
      );
      expect(result.ok).toBe(true);
      expect(result.kind).toBe("websocket");
    }
    expect(a.connects).toHaveLength(2);
    expect(target.upgrades).toContain("/socket");
    expect(secure.upgrades).toContain("/socket");
  });
  it("authenticates to a CONNECT proxy and rejects wrong proxy credentials", async () => {
    const proxy = await startNetworkProxy(undefined, "test:password");
    try {
      install();
      const authenticated = proxy.url.replace("://", "://test:password@");
      expect(await withScope(scope("a", authenticated), async () => (await fetch(target.url)).text())).toBe(
        "ok",
      );
      await expect(withScope(scope("b", proxy.url), () => fetch(target.url))).rejects.toThrow();
    } finally {
      await proxy.close();
    }
  });
  it("does not retry through inherit after a strict routing failure", async () => {
    install();
    const entry = scope("a", a.url, { failureMode: "strict", providers: { a: "proxy" } });
    await expect(withScope(entry, () => fetch(target.url))).rejects.toThrow();
    expect(a.connects).toHaveLength(0);
  });
  it("preserves abort signals while streaming", async () => {
    install();
    const controller = new AbortController();
    const response = await withScope(scope("a", a.url), () =>
      fetch(target.url + "/sse", { signal: controller.signal }),
    );
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await expect(reader.read()).rejects.toThrow();
  });
});

describe("opt-in scoped node:http(s) bridge", () => {
  it("covers Node clients, separates concurrent providers, and leaves unscoped requests alone", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    expect(
      await Promise.all([
        withScope(scope("a", a.url), () => getNode(target.url + "/a")),
        withScope(scope("b", b.url), () => getNode(target.url + "/b")),
        getNode(target.url + "/unscoped"),
      ]),
    ).toEqual(["ok", "ok", "ok"]);
    expect(a.forwards).toEqual(["/a"]);
    expect(b.forwards).toEqual(["/b"]);
    expect(stats.lastRoutes.get("127.0.0.1")?.transport).toBe("node-http");
  });
  it("preserves target TLS CA verification through a proxy", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    expect(await withScope(scope("a", a.url), () => getNode(secure.url, tls.cert))).toBe("ok");
    await expect(withScope(scope("a", a.url), () => getNode(secure.url))).rejects.toThrow();
    expect(a.connects.length).toBeGreaterThanOrEqual(1);
  });
  it("honors private and host-specific rules for credential subrequests", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    expect(
      await withScope(scope("a", a.url, { loopbackAlwaysDirect: true }), () => getNode(target.url)),
    ).toBe("ok");
    expect(a.forwards).toHaveLength(0);
    expect(
      await withScope(scope("a", a.url, { hosts: { "127.0.0.1": "direct" } }), () => getNode(target.url)),
    ).toBe("ok");
    expect(a.forwards).toHaveLength(0);
  });
  it("routes actual Gaxios/node-fetch credential traffic instead of its own ambient agent", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    const client = new Gaxios({ proxy: a.url });
    const result = await withScope(scope("adc", b.url), () =>
      client.request({ url: target.url + "/adc", retry: false }),
    );
    expect(result.data).toBe("ok");
    expect(a.connects).toHaveLength(0);
    expect(a.forwards).toHaveLength(0);
    expect(b.forwards).toEqual(["/adc"]);
  });
  it("rejects a target certificate with a mismatching hostname", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    await expect(
      withScope(
        scope("a", a.url),
        () =>
          new Promise((resolve, reject) => {
            https
              .get(secure.url, { ca: tls.cert, servername: "wrong.test" }, (response) => {
                response.resume();
                resolve(response.statusCode);
              })
              .on("error", reject);
          }),
      ),
    ).rejects.toThrow();
  });
  it("restores the exact original exports after repeated installation", () => {
    const request = http.request,
      get = https.get;
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    const wrapped = http.request;
    bridge.ensure();
    expect(http.request).toBe(wrapped);
    bridge.uninstall();
    expect(http.request).toBe(request);
    expect(https.get).toBe(get);
  });
  it("drives the actual Bedrock adapter via request-level env, without cloud credentials", async () => {
    bridge = new NodeHttpBridge(stats);
    bridge.ensure();
    const provider = amazonBedrockProvider();
    const entry = scope("amazon-bedrock", b.url, { failureMode: "strict" });
    const hooks = new ProviderHooks({ enabled: () => true, scope: () => entry, prepare: prepareSdkOptions });
    hooks.reconcile([{ id: provider.id, value: provider }]);
    try {
      const model: Model<"bedrock-converse-stream"> = {
        id: "local-test",
        name: "local",
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        baseUrl: target.url,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 10,
      };
      const result = await provider
        .stream(
          model,
          normalizeContext({ messages: [{ role: "user", content: "local probe", timestamp: Date.now() }] }),
          {
            maxTokens: 1,
            maxRetries: 0,
            signal: AbortSignal.timeout(5000),
            env: { AWS_BEDROCK_SKIP_AUTH: "1", AWS_REGION: "us-east-1" },
          },
        )
        .result();
      expect(result.errorMessage).toContain("local Bedrock probe");
      expect(b.forwards.some((path) => path.includes("converse-stream"))).toBe(true);
    } finally {
      hooks.uninstall();
    }
  });
});
