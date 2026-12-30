import { describe, expect, it, vi } from "vitest";

import { buildConfig } from "../src/core/config.js";
import { currentScope, withScope, type Operation, type RequestScope } from "../src/core/context.js";
import { ProviderHooks } from "../src/core/provider-hooks.js";
import { prepareSdkOptions } from "../src/core/sdk.js";

function scope(provider: string, operation: Operation): RequestScope {
  return {
    provider,
    operation,
    generation: 7,
    policy: {
      config: buildConfig([]).config,
      hostToProviders: new Map(),
      provider,
      operation,
    },
  };
}
function hooks(): ProviderHooks {
  return new ProviderHooks({ enabled: () => true, scope, prepare: prepareSdkOptions });
}

describe("Provider object decoration", () => {
  it("does not replace the provider, its catalog, this binding, options or events", async () => {
    const manager = hooks();
    const input = { temperature: 0.3 };
    const result = { answer: 42 };
    const provider = {
      id: "a",
      getModels: () => ["stable"],
      async stream(_model: unknown, _context: unknown, options: unknown) {
        expect(this).toBe(provider);
        expect(options).toBe(input);
        await Promise.resolve();
        expect(currentScope()?.provider).toBe("a");
        return result;
      },
    };
    const original: unknown = Reflect.get(provider, "stream");
    manager.reconcile([{ id: "a", value: provider }]);
    expect(await provider.stream({}, {}, input)).toBe(result);
    expect(manager.busy).toBe(false);
    expect(provider.getModels()).toEqual(["stable"]);
    manager.uninstall();
    expect(Reflect.get(provider, "stream") as unknown).toBe(original);
    expect(currentScope()).toBeUndefined();
  });

  it("covers chat, images, classification, deferred, discovery and native auth", async () => {
    const manager = hooks();
    const seen: string[] = [];
    const method = async (): Promise<void> => {
      await Promise.resolve();
      seen.push(`${currentScope()?.provider ?? "none"}/${currentScope()?.operation ?? "none"}`);
    };
    const provider = {
      stream: method,
      streamSimple: method,
      generateImages: method,
      classify: method,
      fetchDeferred: method,
      cancelDeferred: method,
      refreshModels: method,
      auth: {
        apiKey: { login: method, check: method, resolve: method },
        oauth: { login: method, refresh: method, toAuth: method },
      },
    };
    manager.reconcile([{ id: "full", value: provider }]);
    for (const name of [
      "stream",
      "streamSimple",
      "generateImages",
      "classify",
      "fetchDeferred",
      "cancelDeferred",
      "refreshModels",
    ] as const)
      await provider[name]();
    for (const method of Object.values(provider.auth.apiKey)) await method();
    for (const method of Object.values(provider.auth.oauth)) await method();
    expect(seen).toEqual([
      "full/chat",
      "full/chat",
      "full/image",
      "full/classifier",
      "full/deferred",
      "full/deferred",
      "full/discovery",
      ...Array<string>(6).fill("full/auth"),
    ]);
    expect(manager.coverage()[0]?.methods).toHaveLength(13);
    manager.uninstall();
  });

  it("keeps concurrent providers isolated, including nested calls", async () => {
    const manager = hooks();
    const seen: string[] = [];
    const b = {
      async stream() {
        await Promise.resolve();
        seen.push(currentScope()?.provider ?? "none");
      },
    };
    const a = {
      async stream() {
        await b.stream();
        seen.push(currentScope()?.provider ?? "none");
      },
    };
    manager.reconcile([
      { id: "a", value: a },
      { id: "b", value: b },
    ]);
    await Promise.all([a.stream(), b.stream()]);
    expect(seen.sort()).toEqual(["a", "b", "b"]);
    expect(currentScope()).toBeUndefined();
    manager.uninstall();
  });

  it("binds lazy async generators and releases their activity on completion", async () => {
    const manager = hooks();
    const provider = {
      async *stream() {
        expect(currentScope()?.provider).toBe("lazy");
        yield 1;
        await Promise.resolve();
        expect(currentScope()?.operation).toBe("chat");
        yield 2;
      },
    };
    manager.reconcile([{ id: "lazy", value: provider }]);
    const stream = provider.stream();
    expect(manager.busy).toBe(true);
    const values: number[] = [];
    for await (const value of stream) values.push(value);
    expect(values).toEqual([1, 2]);
    expect(manager.busy).toBe(false);
    manager.uninstall();
  });

  it("does not consume or duplicate event-stream events", async () => {
    const manager = hooks();
    let complete: (() => void) | undefined;
    const result = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const events = {
      result: () => result,
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield "start";
        yield "done";
        complete?.();
      },
    };
    const provider = { stream: () => events };
    manager.reconcile([{ id: "stream", value: provider }]);
    const wrapped = provider.stream();
    expect(manager.busy).toBe(true);
    const values: string[] = [];
    for await (const event of wrapped) values.push(event);
    expect(values).toEqual(["start", "done"]);
    await wrapped.result();
    expect(manager.busy).toBe(false);
    manager.uninstall();
  });

  it("restores inherited method descriptors and preserves another extension's replacement", () => {
    const manager = hooks();
    const prototype = { stream: () => 1 };
    const provider = Object.create(prototype) as typeof prototype;
    manager.reconcile([{ id: "a", value: provider }]);
    expect(Object.hasOwn(provider, "stream")).toBe(true);
    manager.uninstall();
    expect(Object.hasOwn(provider, "stream")).toBe(false);
    manager.reconcile([{ id: "a", value: provider }]);
    const later = () => 2;
    provider.stream = later;
    manager.uninstall();
    expect(provider.stream).toBe(later);
  });

  it("reports frozen providers without mutating them", () => {
    const manager = hooks();
    const provider = Object.freeze({ stream: () => 1 });
    manager.reconcile([{ id: "frozen", value: provider }]);
    expect(manager.coverage()[0]?.issues).toContain("stream: not writable");
    expect(provider.stream()).toBe(1);
    manager.uninstall();
  });

  it("reconciles replacements, is idempotent, and releases rejected calls", async () => {
    const manager = hooks();
    const original = vi.fn(() => Promise.reject(new Error("cancelled")));
    const provider = { stream: original };
    manager.reconcile([{ id: "a", value: provider }]);
    const wrapped = provider.stream;
    manager.reconcile([{ id: "a", value: provider }]);
    expect(provider.stream).toBe(wrapped);
    await expect(provider.stream()).rejects.toThrow("cancelled");
    expect(manager.busy).toBe(false);
    const next = { stream: () => currentScope()?.provider };
    manager.reconcile([{ id: "a", value: next }]);
    expect(provider.stream).toBe(original);
    expect(next.stream()).toBe("a");
    manager.uninstall();
  });

  it("does not guess an owner for a shared auth object", async () => {
    const manager = hooks();
    const shared = {
      async refresh() {
        await Promise.resolve();
        return currentScope()?.provider;
      },
    };
    manager.reconcile([
      { id: "a", value: { auth: { oauth: shared } } },
      { id: "b", value: { auth: { oauth: shared } } },
    ]);
    expect(await shared.refresh()).toBeUndefined();
    expect(await withScope(scope("b", "chat"), () => shared.refresh())).toBe("b");
    manager.uninstall();
  });

  it("passes through when disabled and tracks actual session IDs", () => {
    const manager = new ProviderHooks({ enabled: () => false, scope, prepare: prepareSdkOptions });
    const provider = { stream: (_model: unknown, _context: unknown, _options: unknown) => currentScope() };
    manager.reconcile([{ id: "a", value: provider }]);
    expect(provider.stream({}, {}, { sessionId: "test" })).toBeUndefined();
    expect(manager.sessionIds).toEqual([]);
    manager.uninstall();
  });
});
