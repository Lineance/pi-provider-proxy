import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { buildConfig } from "../src/core/config.js";
import { withScope, type RequestScope } from "../src/core/context.js";
import { NativeWebSocketBridge } from "../src/core/websocket.js";
import { ProxyStats } from "../src/core/stats.js";

class Socket {
  static readonly OPEN = 1;
  constructor(
    readonly url: string,
    readonly options?: unknown,
  ) {}
}
const original = globalThis.WebSocket;
let bridge: NativeWebSocketBridge;
const stats = new ProxyStats();
function scope(mode: "proxy" | "direct" | "inherit", enabled = true): RequestScope {
  return {
    provider: "a",
    operation: "chat",
    generation: 1,
    observations: new Set(),
    policy: {
      config: buildConfig([
        { label: "test", raw: { enabled, providers: { a: { mode, proxy: "http://127.0.0.1:7890" } } } },
      ]).config,
      hostToProviders: new Map(),
      provider: "a",
      operation: "chat",
    },
  };
}
function construct(options: unknown): Socket {
  return Reflect.construct(globalThis.WebSocket, ["wss://api.test/responses", options]) as Socket;
}
beforeEach(() => {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  bridge = new NativeWebSocketBridge(stats, true);
});
afterEach(() => {
  bridge.uninstall();
  globalThis.WebSocket = original;
  stats.reset();
});

describe("native Bun WebSocket constructor routing", () => {
  it("preserves protocols, constructor identity checks and static constants", () => {
    bridge.ensure();
    const protocols = ["test"];
    const socket = construct(protocols);
    expect(socket).toBeInstanceOf(Socket);
    expect(socket.options).toBe(protocols);
    expect(globalThis.WebSocket.OPEN).toBe(1);
  });
  it("routes in scope without modifying caller headers/TLS/options", () => {
    bridge.ensure();
    const input = { headers: { "x-test": "preserved" }, tls: { ca: "test CA" }, proxy: "old" };
    const entry = scope("proxy");
    const socket = withScope(entry, () => construct(input));
    expect(socket.options).toEqual({ ...input, proxy: "http://127.0.0.1:7890" });
    expect(input.proxy).toBe("old");
    expect(entry.observations).toEqual(new Set(["native-websocket"]));
    expect(stats.lastRoutes.get("api.test")?.provider).toBe("a");
  });
  it("clears an inherited proxy for explicit direct and preserves inherit", () => {
    bridge.ensure();
    expect(withScope(scope("direct"), () => construct({ proxy: "old" })).options).toEqual({
      proxy: undefined,
    });
    const input = { proxy: "old" };
    expect(withScope(scope("inherit"), () => construct(input)).options).toBe(input);
    expect(withScope(scope("proxy", false), () => construct(input)).options).toBe(input);
  });
  it("converts positional protocols only for an explicitly routed request", () => {
    bridge.ensure();
    expect(withScope(scope("proxy"), () => construct(["p"])).options).toEqual({
      protocols: ["p"],
      proxy: "http://127.0.0.1:7890",
    });
  });
  it("is idempotent and restores only its own constructor", () => {
    bridge.ensure();
    const wrapped = globalThis.WebSocket;
    bridge.ensure();
    expect(globalThis.WebSocket).toBe(wrapped);
    bridge.uninstall();
    expect(globalThis.WebSocket).toBe(Socket);
    expect(
      withScope(
        scope("proxy"),
        () => Reflect.construct(wrapped, ["wss://api.test", { proxy: "old" }]) as Socket,
      ).options,
    ).toEqual({ proxy: "old" });
    bridge.ensure();
    const replacement = class extends Socket {};
    globalThis.WebSocket = replacement as unknown as typeof WebSocket;
    bridge.uninstall();
    expect(globalThis.WebSocket).toBe(replacement);
  });
  it("routes a Pi-cached constructor through the newest bridge after reload", () => {
    bridge.ensure();
    const cached = globalThis.WebSocket;
    bridge.uninstall();
    const next = new NativeWebSocketBridge(stats, true);
    next.ensure();
    try {
      const socket = withScope(
        scope("proxy"),
        () => Reflect.construct(cached, ["wss://api.test", { headers: {} }]) as { options?: unknown },
      );
      expect(socket.options).toEqual({ headers: {}, proxy: "http://127.0.0.1:7890" });
      expect(stats.proxy).toBe(1);
    } finally {
      next.uninstall();
    }
  });
  it("does not wrap the host's undici constructor or a Node runtime", () => {
    bridge.ensure(Socket);
    expect(globalThis.WebSocket).toBe(Socket);
    new NativeWebSocketBridge(stats, false).ensure();
    expect(globalThis.WebSocket).toBe(Socket);
  });
  it("reports a non-writable host constructor without forcing it", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, writable: false, value: Socket });
    try {
      bridge.ensure();
      expect(bridge.describe()).toContain("unavailable");
      expect(globalThis.WebSocket).toBe(Socket);
    } finally {
      Object.defineProperty(globalThis, "WebSocket", descriptor);
    }
  });
});
