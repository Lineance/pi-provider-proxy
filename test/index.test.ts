import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import piProviderProxy from "../src/index.js";
import { ProxyRuntime } from "../src/extension/runtime.js";
import { createFakeApi, createFakeContext, modelsFor } from "./fixtures/fake-pi.js";

let agentDir: string;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "ppp-index-"));
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  process.env["PI_PROVIDER_PROXY_DISABLE"] = "1";
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(agentDir, { recursive: true, force: true });
  delete process.env["PI_CODING_AGENT_DIR"];
  delete process.env["PI_PROVIDER_PROXY_DISABLE"];
});

const MODELS = modelsFor({
  "provider-a": "https://api.example.com",
  "provider-b": "https://api.example.net/v1",
});

async function fire(
  handlers: Map<string, ((event: never, ctx: ExtensionContext) => unknown)[]>,
  name: string,
  ctx: ExtensionContext,
): Promise<void> {
  for (const handler of handlers.get(name) ?? []) {
    await handler(undefined as never, ctx);
  }
}

describe("extension entry point", () => {
  it("registers the /proxy command and lifecycle handlers", () => {
    const fake = createFakeApi();
    piProviderProxy(fake.api);

    expect(fake.registeredCommands).toContain("proxy");
    expect([...fake.handlers.keys()].sort()).toEqual([
      "agent_start",
      "model_select",
      "session_shutdown",
      "session_start",
      "turn_start",
    ]);
  });

  it("installs nothing when disabled by env, and survives session_start", async () => {
    const fake = createFakeApi();
    piProviderProxy(fake.api);
    const { ctx, ui } = createFakeContext({ models: MODELS, cwd: agentDir });

    await fire(fake.handlers, "session_start", ctx);
    expect(ui.notifications).toEqual([]);

    await fire(fake.handlers, "agent_start", ctx);
    await fire(fake.handlers, "model_select", ctx);
    await fire(fake.handlers, "session_shutdown", ctx);
    expect(ui.notifications).toEqual([]);
  });

  it("shows a minimal inactive badge when dispatcher installation is disabled", async () => {
    writeFileSync(
      join(agentDir, "pi-provider-proxy.json"),
      JSON.stringify({ providers: { "provider-a": "proxy", "provider-b": "direct" } }),
    );

    const fake = createFakeApi();
    piProviderProxy(fake.api);
    const { ctx, ui } = createFakeContext({ models: MODELS, cwd: agentDir });

    await fire(fake.handlers, "session_start", ctx);
    // The escape hatch disables installation, so the badge must not claim active.
    expect(ui.statuses.get("provider-proxy")).toBe("proxy: inactive");
    expect(ui.themeCalls).toContainEqual({ color: "dim", text: "proxy: inactive" });
  });

  it("colors active with accent and refreshes from the live theme at agent/turn boundaries", async () => {
    vi.spyOn(ProxyRuntime.prototype, "installState").mockReturnValue({
      status: "installed",
      undiciPath: "/example/undici/index.js",
      affectsPi: true,
    });
    writeFileSync(join(agentDir, "pi-provider-proxy.json"), JSON.stringify({ statusLine: "always" }));
    let palette = "first";
    const fake = createFakeApi();
    piProviderProxy(fake.api);
    const { ctx, ui } = createFakeContext({
      cwd: agentDir,
      themeFg: (color, text) => `${palette}:${color}:${text}`,
    });
    await fire(fake.handlers, "session_start", ctx);
    expect(ui.statuses.get("provider-proxy")).toBe("first:accent:proxy: active");
    palette = "second";
    await fire(fake.handlers, "agent_start", ctx);
    expect(ui.statuses.get("provider-proxy")).toBe("second:accent:proxy: active");
    palette = "third";
    await fire(fake.handlers, "turn_start", ctx);
    expect(ui.statuses.get("provider-proxy")).toBe("third:accent:proxy: active");
    await fire(fake.handlers, "session_shutdown", ctx);
  });

  it("warns once about config problems", async () => {
    writeFileSync(
      join(agentDir, "pi-provider-proxy.json"),
      JSON.stringify({ providers: { a: "sideways" }, huh: 1 }),
    );

    const fake = createFakeApi();
    piProviderProxy(fake.api);
    const { ctx, ui } = createFakeContext({ models: MODELS, cwd: agentDir });

    await fire(fake.handlers, "session_start", ctx);
    expect(ui.notifications).toHaveLength(1);
    expect(ui.notifications[0]?.type).toBe("warning");
    expect(ui.notifications[0]?.message).toContain("config problems");
    expect(ui.notifications[0]?.message).toContain("providers.a");
  });

  it("does not register a status line when statusLine is off", async () => {
    writeFileSync(
      join(agentDir, "pi-provider-proxy.json"),
      JSON.stringify({ statusLine: "off", providers: { "provider-a": "direct" } }),
    );

    const fake = createFakeApi();
    piProviderProxy(fake.api);
    const { ctx, ui } = createFakeContext({ models: MODELS, cwd: agentDir });

    await fire(fake.handlers, "session_start", ctx);
    expect(ui.statuses.get("provider-proxy")).toBeUndefined();
  });

  it("warns when an unenabled project config is present", async () => {
    const projectCwd = mkdtempSync(join(tmpdir(), "ppp-index-proj-"));
    try {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      writeFileSync(
        join(projectCwd, ".pi", "pi-provider-proxy.json"),
        JSON.stringify({ default: { mode: "proxy", proxy: "http://127.0.0.1:7890" } }),
      );

      const fake = createFakeApi();
      piProviderProxy(fake.api);
      const { ctx, ui } = createFakeContext({ models: MODELS, cwd: projectCwd });

      await fire(fake.handlers, "session_start", ctx);
      const notice = ui.notifications.at(-1);
      expect(notice?.type).toBe("warning");
      expect(notice?.message).toContain("/proxy project allow");
    } finally {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });
});
