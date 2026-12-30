import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleCommand, parseArgs, parseRuleArgs } from "../src/extension/commands.js";
import { ProxyRuntime } from "../src/extension/runtime.js";
import { createFakeApi, createFakeContext, modelsFor } from "./fixtures/fake-pi.js";

const PROXY = "http://127.0.0.1:7890";

let agentDir: string;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "ppp-cmd-"));
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  process.env["PI_PROVIDER_PROXY_DISABLE"] = "1"; // keep the real dispatcher untouched
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(agentDir, { recursive: true, force: true });
  delete process.env["PI_CODING_AGENT_DIR"];
  delete process.env["PI_PROVIDER_PROXY_DISABLE"];
});

function runtimeWith(models: Record<string, string>): ProxyRuntime {
  const { api } = createFakeApi();
  const runtime = new ProxyRuntime({ api, env: process.env });
  const { ctx } = createFakeContext({ models: modelsFor(models), cwd: agentDir });
  // refresh() is async; tests await it explicitly where it matters.
  void runtime.refresh(ctx);
  return runtime;
}

async function freshRuntime(models: Record<string, string>): Promise<ProxyRuntime> {
  const { api } = createFakeApi();
  const runtime = new ProxyRuntime({ api, env: process.env });
  const { ctx } = createFakeContext({ models: modelsFor(models), cwd: agentDir });
  await runtime.refresh(ctx);
  return runtime;
}

describe("parseArgs", () => {
  it("splits positionals and targets", () => {
    expect(parseArgs("  provider-a proxy http://127.0.0.1:7890 --project ")).toEqual({
      positional: ["provider-a", "proxy", PROXY],
      target: "project",
    });
  });

  it("defaults to the global target", () => {
    expect(parseArgs("on").target).toBe("global");
  });
});

describe("parseRuleArgs", () => {
  it("parses the three modes", () => {
    expect(parseRuleArgs(["direct"])).toEqual({ rule: { mode: "direct" } });
    expect(parseRuleArgs(["inherit"])).toEqual({ rule: { mode: "inherit" } });
    expect(parseRuleArgs(["proxy", PROXY])).toEqual({ rule: { mode: "proxy", proxy: PROXY } });
  });

  it("rejects missing or invalid arguments", () => {
    expect(parseRuleArgs([]).error).toMatch(/missing mode/);
    expect(parseRuleArgs(["sideways"]).error).toMatch(/unknown mode/);
    expect(parseRuleArgs(["direct", PROXY]).error).toMatch(/takes no proxy URL/);
    expect(parseRuleArgs(["proxy"]).error).toMatch(/needs a proxy URL/);
    expect(parseRuleArgs(["proxy", "socks5://127.0.0.1:1"]).error).toMatch(/unsupported protocol/);
  });
});

describe("/proxy command", () => {
  it("prints an overview with providers and their effective routes", async () => {
    const runtime = await freshRuntime({
      "provider-a": "https://api.example.com",
      "provider-b": "https://api.example.net/v1",
    });
    const { ctx, ui } = createFakeContext({
      models: modelsFor({
        "provider-a": "https://api.example.com",
        "provider-b": "https://api.example.net/v1",
      }),
    });

    await handleCommand(runtime, "", ctx);

    const output = ui.notifications.map((entry) => entry.message).join("\n");
    expect(output).toContain("pi-provider-proxy");
    expect(output).toContain("provider-b");
    expect(output).toContain("default: inherit");
  });

  it("sets a provider rule and persists it to the global file", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    await handleCommand(runtime, `provider-a proxy ${PROXY}`, ctx);

    expect(ui.notifications.at(-1)?.message).toContain(`provider-a → proxy via ${PROXY}`);
    expect(runtime.config.providers["provider-a"]).toEqual({ mode: "proxy", proxy: PROXY });
    expect(existsSync(join(agentDir, "pi-provider-proxy.json"))).toBe(true);
  });

  it("removes a rule with inherit and updates the status line", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    await handleCommand(runtime, `provider-a proxy ${PROXY}`, ctx);
    await handleCommand(runtime, "provider-a inherit", ctx);

    expect(runtime.config.providers["provider-a"]).toBeUndefined();
    expect(ui.statuses.get("provider-proxy")).toBeUndefined();
  });

  it("switches the master flag", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    await handleCommand(runtime, "off", ctx);
    expect(runtime.config.enabled).toBe(false);
    expect(ui.statuses.get("provider-proxy")).toBe("proxy: off");

    await handleCommand(runtime, "on", ctx);
    expect(runtime.config.enabled).toBe(true);
  });

  it("never leaks another layer's rules into the file it writes", async () => {
    const projectCwd = mkdtempSync(join(tmpdir(), "ppp-layers-"));
    try {
      const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
      const { ctx } = createFakeContext({
        models: modelsFor({ "provider-a": "https://api.example.com" }),
        cwd: projectCwd,
        projectTrusted: true,
      });
      await handleCommand(runtime, "project allow", ctx);
      await handleCommand(runtime, "project-only proxy http://127.0.0.1:7899 --project", ctx);
      await handleCommand(runtime, "global-only direct", ctx);

      const globalBody = JSON.parse(readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8")) as {
        providers?: Record<string, unknown>;
      };
      const projectBody = JSON.parse(
        readFileSync(join(projectCwd, ".pi", "pi-provider-proxy.json"), "utf8"),
      ) as {
        providers?: Record<string, unknown>;
      };

      expect(Object.keys(globalBody.providers ?? {})).toEqual(["global-only"]);
      expect(Object.keys(projectBody.providers ?? {})).toEqual(["project-only"]);
      expect(runtime.config.providers["project-only"]).toEqual({
        mode: "proxy",
        proxy: "http://127.0.0.1:7899",
      });
      expect(runtime.config.providers["global-only"]).toEqual({ mode: "direct" });
    } finally {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });

  it("refuses project writes until the layer is allowed", async () => {
    const projectCwd = mkdtempSync(join(tmpdir(), "ppp-deny-"));
    try {
      const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
      const { ctx, ui } = createFakeContext({
        models: modelsFor({ "provider-a": "https://api.example.com" }),
        cwd: projectCwd,
        projectTrusted: true,
      });
      await runtime.refresh(ctx);

      await handleCommand(runtime, "provider-a direct --project", ctx);
      expect(ui.notifications.at(-1)?.type).toBe("error");
      expect(ui.notifications.at(-1)?.message).toMatch(/project proxy layer is not enabled/);
      expect(existsSync(join(projectCwd, ".pi", "pi-provider-proxy.json"))).toBe(false);

      await handleCommand(runtime, "project deny", ctx);
      expect(runtime.projectDecision).toBe("deny");
      await handleCommand(runtime, "project", ctx);
      expect(ui.notifications.at(-1)?.message).toContain("decision: deny");
      expect(ui.notifications.at(-1)?.message).toContain("never load");

      await handleCommand(runtime, "project clear", ctx);
      expect(runtime.projectDecision).toBeUndefined();
    } finally {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });

  it("writes to the project layer on request", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const projectCwd = mkdtempSync(join(tmpdir(), "ppp-proj-"));
    try {
      const { ctx } = createFakeContext({
        models: modelsFor({ "provider-a": "https://api.example.com" }),
        cwd: projectCwd,
        projectTrusted: true,
      });
      await handleCommand(runtime, "project allow", ctx);
      await handleCommand(runtime, "provider-b direct --project", ctx);
      expect(existsSync(join(projectCwd, ".pi", "pi-provider-proxy.json"))).toBe(true);
    } finally {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite a layer that changed on disk since load", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    const globalPath = join(agentDir, "pi-provider-proxy.json");
    writeFileSync(globalPath, JSON.stringify({ providers: { "external-edit": "direct" } }));
    await handleCommand(runtime, "on", ctx);

    expect(ui.notifications.at(-1)?.type).toBe("error");
    expect(ui.notifications.at(-1)?.message).toMatch(/changed on disk.*reload/s);
    expect(JSON.parse(readFileSync(globalPath, "utf8"))).toEqual({
      providers: { "external-edit": "direct" },
    });
  });

  it("refuses to write when the layer file cannot be parsed", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    const globalPath = join(agentDir, "pi-provider-proxy.json");
    writeFileSync(globalPath, "{oops");
    await handleCommand(runtime, "off", ctx);

    expect(ui.notifications.at(-1)?.type).toBe("error");
    expect(ui.notifications.at(-1)?.message).toMatch(/cannot update.*fix the file/s);
    expect(readFileSync(globalPath, "utf8")).toBe("{oops");
  });

  it("warns when an allowlisted project is untrusted, and clears projectLoaded with the layer", async () => {
    const projectCwd = mkdtempSync(join(tmpdir(), "ppp-untrusted-"));
    try {
      mkdirSync(join(projectCwd, ".pi"), { recursive: true });
      writeFileSync(
        join(projectCwd, ".pi", "pi-provider-proxy.json"),
        JSON.stringify({ providers: { "project-a": "direct" } }),
      );
      const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
      const { ctx, ui } = createFakeContext({
        models: modelsFor({ "provider-a": "https://api.example.com", "project-a": "https://p.example.net" }),
        cwd: projectCwd,
        projectTrusted: false,
      });

      await handleCommand(runtime, "project allow", ctx);
      expect(runtime.projectDecision).toBe("allow");
      expect(runtime.projectAllowed).toBe(false);
      expect(runtime.projectNotice()).toMatch(/allowlisted but pi considers this project untrusted/);
      expect(ui.notifications.at(-1)?.message).toMatch(/not active/);

      // Trusted now: the layer loads; removing its last rule clears projectLoaded.
      const trusted = createFakeContext({
        models: modelsFor({ "provider-a": "https://api.example.com", "project-a": "https://p.example.net" }),
        cwd: projectCwd,
        projectTrusted: true,
      });
      await handleCommand(runtime, "reload", trusted.ctx);
      expect(runtime.configPaths.projectLoaded).toBe(true);
      await handleCommand(runtime, "project-a inherit --project", trusted.ctx);
      expect(runtime.configPaths.projectLoaded).toBe(false);
      expect(existsSync(join(projectCwd, ".pi", "pi-provider-proxy.json"))).toBe(true);
    } finally {
      rmSync(projectCwd, { recursive: true, force: true });
    }
  });

  it("reports invalid input without throwing", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({});

    await handleCommand(runtime, "provider-a sideways", ctx);
    expect(ui.notifications.at(-1)?.type).toBe("error");
    expect(ui.notifications.at(-1)?.message).toMatch(/unknown mode/);

    await handleCommand(runtime, "host", ctx);
    expect(ui.notifications.at(-1)?.message).toMatch(/\/proxy host/);

    await handleCommand(runtime, "test", ctx);
    expect(ui.notifications.at(-1)?.message).toMatch(/\/proxy test/);

    await handleCommand(runtime, "why", ctx);
    expect(ui.notifications.at(-1)?.message).toMatch(/\/proxy why/);
  });

  it("answers why/stats/detail queries", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({
      models: modelsFor({ "provider-a": "https://api.example.com" }),
    });

    await handleCommand(runtime, "why provider-a", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("provider: provider-a");

    await handleCommand(runtime, "why api.example.com", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("route: inherit");

    await handleCommand(runtime, "provider-a", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("provider: provider-a");

    await handleCommand(runtime, "stats", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("direct 0");

    await handleCommand(runtime, "help", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("/proxy test <provider>");
  });

  it("handles host rules and conflicts", async () => {
    const runtime = runtimeWith({ a: "https://shared.test/v1", b: "https://shared.test/v2" });
    const { ctx, ui } = createFakeContext({
      models: modelsFor({ a: "https://shared.test/v1", b: "https://shared.test/v2" }),
    });

    await handleCommand(runtime, "", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("claimed by several providers");

    await handleCommand(runtime, `host shared.test proxy ${PROXY}`, ctx);
    expect(runtime.config.hosts["shared.test"]).toEqual({ mode: "proxy", proxy: PROXY });
    expect(ui.notifications.at(-1)?.message).toContain("hosts[shared.test]");
  });

  it("reports and edits the status-line settings", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const models = modelsFor({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models });

    await handleCommand(runtime, "provider-a proxy " + PROXY, ctx);
    await handleCommand(runtime, "status", ctx);
    const preview = ui.notifications.at(-1)?.message ?? "";
    expect(preview).toContain("status line: auto");
    expect(preview).toContain("active color: accent");
    expect(preview).toContain("legacy direct-only visibility: off");
    expect(preview).toContain("preview: proxy: inactive");
    expect(preview).not.toContain("provider-a→");

    await handleCommand(runtime, "status always", ctx);
    expect(runtime.config.statusLine).toBe("always");

    await handleCommand(runtime, "status direct on", ctx);
    expect(runtime.config.statusLineShowDirect).toBe(true);

    await handleCommand(runtime, "status off", ctx);
    expect(runtime.config.statusLine).toBe("off");
    expect(ui.statuses.get("provider-proxy")).toBeUndefined();

    await handleCommand(runtime, "status sideways", ctx);
    expect(ui.notifications.at(-1)?.type).toBe("error");

    await handleCommand(runtime, "status direct maybe", ctx);
    expect(ui.notifications.at(-1)?.type).toBe("error");
  });

  it("persists status colors, colors the footer but keeps diagnostics plain", async () => {
    const runtime = await freshRuntime({});
    vi.spyOn(runtime, "installState").mockReturnValue({
      status: "installed",
      undiciPath: "/example/undici/index.js",
      affectsPi: true,
    });
    const { ctx, ui } = createFakeContext({
      cwd: agentDir,
      themeFg: (color, text) => `\u001b[${color}]${text}`,
    });
    await handleCommand(runtime, "status always", ctx);
    await handleCommand(runtime, "status color success", ctx);
    expect(runtime.config.statusLineColor).toBe("success");
    expect(JSON.parse(readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8"))).toMatchObject({
      statusLineColor: "success",
    });
    expect(ui.statuses.get("provider-proxy")).toBe("\u001b[success]proxy: active");
    await handleCommand(runtime, "status", ctx);
    expect(ui.notifications.at(-1)?.message).toContain("active color: success");
    expect(ui.notifications.at(-1)?.message).not.toContain("\u001b");
    await handleCommand(runtime, "status color text", ctx);
    expect(ui.statuses.get("provider-proxy")).toBe("proxy: active");
    await handleCommand(runtime, "off", ctx);
    expect(ui.statuses.get("provider-proxy")).toBe("\u001b[dim]proxy: off");
  });

  it.each(["status color", "status color blue", "status color #00aaff", "status color accent extra"])(
    "rejects %s without writing config",
    async (command) => {
      const runtime = await freshRuntime({});
      const { ctx, ui } = createFakeContext({ cwd: agentDir });
      await handleCommand(runtime, "status always", ctx);
      const before = readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8");
      await handleCommand(runtime, command, ctx);
      expect(ui.notifications.at(-1)?.type).toBe("error");
      expect(runtime.config.statusLineColor).toBe("accent");
      expect(readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8")).toBe(before);
    },
  );

  it("writes project-only colors without copying the global layer", async () => {
    const runtime = await freshRuntime({});
    const { ctx } = createFakeContext({ cwd: agentDir, projectTrusted: true });
    await handleCommand(runtime, "project allow", ctx);
    await handleCommand(runtime, "status color success", ctx);
    const before = readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8");
    await handleCommand(runtime, "status color muted --project", ctx);
    expect(runtime.config.statusLineColor).toBe("muted");
    expect(JSON.parse(readFileSync(join(agentDir, ".pi", "pi-provider-proxy.json"), "utf8"))).toEqual({
      $schema: "https://unpkg.com/pi-provider-proxy/schema.json",
      statusLineColor: "muted",
    });
    expect(readFileSync(join(agentDir, "pi-provider-proxy.json"), "utf8")).toBe(before);
    await handleCommand(runtime, "reload", ctx);
    expect(runtime.config.statusLineColor).toBe("muted");
  });

  it("shows the status-line mode in the overview", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx, ui } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });
    await handleCommand(runtime, "", ctx);
    expect(ui.notifications.at(-1)?.message).toContain(
      "status line: auto (minimal; legacy direct-only visibility: off)",
    );
  });

  it("sets the default rule", async () => {
    const runtime = await freshRuntime({ "provider-a": "https://api.example.com" });
    const { ctx } = createFakeContext({ models: modelsFor({ "provider-a": "https://api.example.com" }) });

    await handleCommand(runtime, `default proxy ${PROXY}`, ctx);
    expect(runtime.config.default).toEqual({ mode: "proxy", proxy: PROXY });

    await handleCommand(runtime, "default", ctx);
    expect(runtime.installState()).toBeDefined();
  });
});
