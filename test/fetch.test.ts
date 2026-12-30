import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Request as UndiciRequest } from "undici";
import { buildConfig } from "../src/core/config.js";
import { withScope, type RequestScope } from "../src/core/context.js";
import { ScopedFetchBridge, type FetchTransport } from "../src/core/fetch.js";
import { ProxyStats } from "../src/core/stats.js";
import type { Dispatcher } from "../src/types.js";

const hostFetch = globalThis.fetch;
const dispatcher: Dispatcher = {
  dispatch: () => true,
  close: () => Promise.resolve(),
  destroy: () => Promise.resolve(),
};
const stats = new ProxyStats();
let bridge: ScopedFetchBridge;
let original: ReturnType<typeof vi.fn<typeof fetch>>;
let backend: ReturnType<typeof vi.fn<typeof fetch>>;
let transport: FetchTransport | undefined;
function scope(mode: "direct" | "proxy" | "inherit" = "proxy", strict = true): RequestScope {
  return {
    provider: "p",
    operation: "auth",
    generation: 1,
    observations: new Set(),
    policy: {
      config: buildConfig([
        {
          label: "test",
          raw: {
            failureMode: strict ? "strict" : "compat",
            providers: { p: { mode, proxy: "http://127.0.0.1:7890" } },
          },
        },
      ]).config,
      provider: "p",
      operation: "auth",
      hostToProviders: new Map(),
    },
  };
}
beforeEach(() => {
  original = vi.fn<typeof fetch>(() => Promise.resolve(new Response("native")));
  backend = vi.fn<typeof fetch>(() => Promise.resolve(new Response("routed")));
  globalThis.fetch = original;
  transport = { fetch: backend, dispatcher, Request: UndiciRequest as unknown as typeof Request };
  bridge = new ScopedFetchBridge(() => transport, stats);
});
afterEach(() => {
  bridge.uninstall();
  globalThis.fetch = hostFetch;
  stats.reset();
});

describe("Provider-scoped native fetch bridge", () => {
  it("changes only scoped HTTP(S) requests and leaves inherit and non-network inputs native", async () => {
    bridge.ensure();
    expect(await (await fetch("https://a.test")).text()).toBe("native");
    expect(await withScope(scope("inherit"), async () => (await fetch("https://a.test")).text())).toBe(
      "native",
    );
    expect(await withScope(scope(), async () => (await fetch("data:text/plain,ok")).text())).toBe("native");
    const entry = scope();
    expect(
      await withScope(entry, async () =>
        (await fetch("https://a.test/token", { method: "POST", body: "local" })).text(),
      ),
    ).toBe("routed");
    expect(backend).toHaveBeenCalledWith(
      "https://a.test/token",
      expect.objectContaining({ dispatcher, method: "POST" }),
    );
    expect(await new Response(backend.mock.calls[0]?.[1]?.body).text()).toBe("local");
    expect(entry.observations).toContain("scoped-fetch");
    expect(original).toHaveBeenCalledTimes(3);
  });

  it("translates a host-native Request without buffering its body or changing signal semantics", async () => {
    bridge.ensure();
    backend.mockImplementation(async (input, options) => {
      expect(input).toBe("https://a.test/token");
      expect(options?.method).toBe("POST");
      expect(new Headers(options?.headers).get("x-test")).toBe("preserved");
      expect(await new Response(options?.body).text()).toBe("streamed body");
      return new Response("ok");
    });
    const controller = new AbortController();
    const request = new Request("https://a.test/token", {
      method: "POST",
      headers: { "x-test": "preserved" },
      body: "streamed body",
      signal: controller.signal,
    });
    await withScope(scope(), () => fetch(request));
    expect(request.bodyUsed).toBe(true);
    controller.abort();
    expect(backend.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("preserves undici Request identity and caller options", async () => {
    bridge.ensure();
    const request = new UndiciRequest("https://a.test");
    const options = { redirect: "manual" as const, headers: { "x-test": "v" } };
    await withScope(scope(), () => fetch(request as unknown as Request, options));
    expect(backend.mock.calls[0]?.[0]).toBe(request);
    expect(options).toEqual({ redirect: "manual", headers: { "x-test": "v" } });
  });

  it("blocks unsupported custom transport settings in strict and reports partial compat coverage", async () => {
    bridge.ensure();
    const options = { tls: { ca: "test" } } as RequestInit;
    await expect(withScope(scope(), () => fetch("https://a.test", options))).rejects.toThrow(
      "custom fetch TLS",
    );
    expect(backend).not.toHaveBeenCalled();
    expect(
      await withScope(scope("proxy", false), async () => (await fetch("https://a.test", options)).text()),
    ).toBe("native");
    expect(bridge.diagnostics().join(" ")).toContain("partial coverage");
  });

  it("injects only managed request fetches and leaves the AWS SDK contract unchanged", () => {
    bridge.ensure();
    const input = { temperature: 1 };
    expect(bridge.prepare("openai-responses", input)).toEqual({ ...input, fetch: globalThis.fetch });
    expect(bridge.prepare("bedrock-converse-stream", input)).toBe(input);
    const custom = { fetch: vi.fn() };
    expect(bridge.prepare("openai-responses", custom)).toBe(custom);
    expect(bridge.managed(original)).toBe(true);
  });

  it("is reload-safe for previously captured wrappers and restores only its own function", async () => {
    bridge.ensure();
    const cached = globalThis.fetch;
    bridge.uninstall();
    const next = new ScopedFetchBridge(() => transport, stats);
    next.ensure();
    try {
      expect(await withScope(scope(), async () => (await cached("https://a.test")).text())).toBe("routed");
      const replacement = vi.fn<typeof fetch>(() => Promise.resolve(new Response("other")));
      globalThis.fetch = replacement;
      next.uninstall();
      expect(globalThis.fetch).toBe(replacement);
    } finally {
      next.uninstall();
    }
  });

  it("reports missing transports and native read-only globals without forcing ownership", async () => {
    transport = undefined;
    bridge.ensure();
    expect(bridge.describe()).toContain("unavailable");
    transport = { fetch: backend, dispatcher };
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    Object.defineProperty(globalThis, "fetch", { value: original, configurable: true, writable: false });
    try {
      bridge.ensure();
      expect(bridge.describe()).toContain("PARTIAL");
      const injected = bridge.prepare("openai-responses", {}) as { fetch: typeof fetch };
      expect(await withScope(scope(), async () => (await injected.fetch("https://a.test")).text())).toBe(
        "routed",
      );
    } finally {
      Object.defineProperty(globalThis, "fetch", descriptor);
    }
  });
});
