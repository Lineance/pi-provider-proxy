import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentScope } from "../src/core/context.js";
import { handleCommand } from "../src/extension/commands.js";
import { ProxyRuntime } from "../src/extension/runtime.js";
import { createFakeApi, createFakeContext } from "./fixtures/fake-pi.js";

let directory: string;
let runtime: ProxyRuntime;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ppp-runtime-"));
  runtime = new ProxyRuntime({
    api: createFakeApi().api,
    env: { PI_CODING_AGENT_DIR: directory },
    cleanupSession: vi.fn(),
  });
});
afterEach(async () => {
  await runtime.uninstall();
  rmSync(directory, { recursive: true, force: true });
});

describe("runtime lifecycle and diagnostic accuracy", () => {
  it("keeps full URLs and indexes image/classifier-only providers", async () => {
    const { ctx } = createFakeContext({
      cwd: directory,
      models: [
        { provider: "image", baseUrl: "http://127.0.0.1:8123/v1/images?token=hidden", type: "image" },
        { provider: "classifier", baseUrl: "https://class.test:8443/decide", type: "classifier" },
      ],
    });
    await runtime.refresh(ctx);
    expect(runtime.baseUrlFor("image")).toBe("http://127.0.0.1:8123/v1/images?token=hidden");
    expect(runtime.providerHosts("classifier")).toEqual(["class.test"]);
    const fakeFetch = vi.fn((_input: unknown) => Promise.resolve(new Response("ok")));
    const result = await runtime.probe("image", fakeFetch);
    expect(fakeFetch.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8123/v1/images?token=hidden");
    expect(result.url).not.toContain("hidden");
    expect(result.observedAdapters).toEqual([]);
  });

  it("wraps zero-model registered providers for login and discovery without re-registering", async () => {
    const provider = {
      baseUrl: "https://empty.test",
      getModels: () => [],
      auth: { oauth: { login: () => currentScope()?.operation, refresh: () => currentScope()?.provider } },
      refreshModels: () => currentScope()?.operation,
    };
    const { ctx } = createFakeContext({ cwd: directory, providers: { empty: provider } });
    await runtime.refresh(ctx);
    expect(provider.auth.oauth.login()).toBe("auth");
    expect(provider.auth.oauth.refresh()).toBe("empty");
    expect(provider.refreshModels()).toBe("discovery");
    expect(runtime.capabilities("empty").join("\n")).toContain("oauth.refresh");
    expect(runtime.knownProviders.has("empty")).toBe(true);
  });

  it("rejects route mutations during active streams before writing configuration", async () => {
    let finish: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const provider = { getModels: () => [], stream: () => pending };
    const { ctx } = createFakeContext({ cwd: directory, providers: { a: provider } });
    await runtime.refresh(ctx);
    const stream = provider.stream();
    expect(() => {
      runtime.setDefaultRule({ mode: "direct" });
    }).toThrow("calls are active");
    expect(existsSync(join(directory, "pi-provider-proxy.json"))).toBe(false);
    finish?.();
    await stream;
    await Promise.resolve();
    expect(() => {
      runtime.setDefaultRule({ mode: "direct" });
    }).not.toThrow();
  });

  it("changes status color during active calls without retiring sessions or changing routes", async () => {
    const cleanup = vi.fn();
    await runtime.uninstall();
    runtime = new ProxyRuntime({
      api: createFakeApi().api,
      env: { PI_CODING_AGENT_DIR: directory },
      cleanupSession: cleanup,
    });
    let finish: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const provider = { getModels: () => [], stream: (_m: unknown, _c: unknown, _o: unknown) => pending };
    const { ctx } = createFakeContext({ cwd: directory, providers: { a: provider } });
    await runtime.refresh(ctx);
    const stream = provider.stream({}, {}, { sessionId: "example-session" });
    try {
      runtime.setStatusLineColor("muted");
      expect(runtime.config.statusLineColor).toBe("muted");
      expect(runtime.config.default.mode).toBe("inherit");
      expect(cleanup).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(join(directory, "pi-provider-proxy.json"), "utf8"))).toMatchObject({
        statusLineColor: "muted",
      });
    } finally {
      finish?.();
      await stream;
    }
  });

  it("cleans shared host session resources before switching cached connection routes", async () => {
    const cleanup = vi.fn();
    await runtime.uninstall();
    runtime = new ProxyRuntime({
      api: createFakeApi().api,
      env: { PI_CODING_AGENT_DIR: directory },
      cleanupSession: cleanup,
    });
    const provider = { getModels: () => [], stream: (_m: unknown, _c: unknown, _o: unknown) => "done" };
    const { ctx } = createFakeContext({ cwd: directory, providers: { a: provider } });
    await runtime.refresh(ctx);
    provider.stream({}, {}, { sessionId: "actual-session" });
    runtime.setDefaultRule({ mode: "direct" });
    expect(cleanup).toHaveBeenCalledExactlyOnceWith("actual-session");
  });

  it("requires restart instead of silently reusing cached connections when cleanup is absent", async () => {
    await runtime.uninstall();
    runtime = new ProxyRuntime({ api: createFakeApi().api, env: { PI_CODING_AGENT_DIR: directory } });
    const provider = { getModels: () => [], stream: (_m: unknown, _c: unknown, _o: unknown) => "done" };
    const { ctx } = createFakeContext({ cwd: directory, providers: { a: provider } });
    await runtime.refresh(ctx);
    provider.stream({}, {}, { sessionId: "cached-session" });
    expect(() => {
      runtime.setDefaultRule({ mode: "direct" });
    }).toThrow("restart Pi");
    expect(runtime.config.default.mode).toBe("inherit");
  });

  it("reconciles provider replacements and restores methods on shutdown", async () => {
    const original = () => currentScope()?.provider;
    const a = { getModels: () => [], stream: original };
    const providers = { a };
    const { ctx } = createFakeContext({ cwd: directory, providers });
    await runtime.refresh(ctx);
    expect(a.stream()).toBe("a");
    const next = { getModels: () => [], stream: original };
    providers.a = next;
    runtime.syncProviders(ctx);
    expect(a.stream).toBe(original);
    expect(next.stream()).toBe("a");
    await runtime.uninstall();
    expect(next.stream).toBe(original);
  });

  it("blocks strict auth when native fetch cannot be bridged, rather than claiming coverage", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    const native = vi.fn<typeof fetch>(() => Promise.resolve(new Response("native")));
    Object.defineProperty(globalThis, "fetch", { value: native, writable: false, configurable: true });
    const resolve = vi.fn(() => "should not run");
    const provider = { getModels: () => [], auth: { apiKey: { resolve } } };
    try {
      runtime.setFailureMode("strict");
      const { ctx } = createFakeContext({ cwd: directory, providers: { frozenFetch: provider } });
      await runtime.refresh(ctx);
      expect(() => provider.auth.apiKey.resolve()).toThrow("strict auth/discovery");
      expect(resolve).not.toHaveBeenCalled();
      expect(runtime.capabilities().join("\n")).toContain("PARTIAL");
    } finally {
      Object.defineProperty(globalThis, "fetch", descriptor);
    }
  });

  it("commands expose operation rules, failure policy and coverage limits", async () => {
    const { ctx, ui } = createFakeContext({ cwd: directory });
    await runtime.refresh(ctx);
    await handleCommand(runtime, "operation a auth direct", ctx);
    expect(runtime.config.operations["a"]?.auth).toEqual({ mode: "direct" });
    await handleCommand(runtime, "operation a auth clear", ctx);
    expect(runtime.config.operations["a"]?.auth).toBeUndefined();
    await handleCommand(runtime, "policy strict", ctx);
    expect(runtime.config.failureMode).toBe("strict");
    await handleCommand(runtime, "coverage", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("not an OS network sandbox");
    await handleCommand(runtime, "adapter node-http on", ctx);
    expect(runtime.config.nodeHttp).toBe(true);
    expect(ui.notifications.at(-1)?.message).toContain("bridge: installed");
    await handleCommand(runtime, "adapter node-http off", ctx);
    expect(runtime.config.nodeHttp).toBe(false);
  });
});
