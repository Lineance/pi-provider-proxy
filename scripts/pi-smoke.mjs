/** Real Pi loader + scoped auth/login/refresh/discovery + model SSE, entirely local. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { startNetworkProxy, startNetworkTarget } from "../test/fixtures/network.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
const directory = await mkdtemp(join(tmpdir(), "ppp-pi-smoke-"));
// Different ports prove each operation crosses CONNECT, not just model inference.
const endpoints = await Promise.all(Array.from({ length: 5 }, () => startNetworkTarget()));
const [target, auth, login, refresh, discovery] = endpoints;
const proxy = await startNetworkProxy();
let child;
try {
  const extension = join(directory, "local-provider.mjs");
  await writeFile(
    extension,
    `
import { createProvider, openAICompletionsApi } from "@earendil-works/pi-ai";
export default function(pi) {
  const model = { id: "local", name: "Local smoke", provider: "proxy-smoke", api: "openai-completions", baseUrl: ${JSON.stringify(target.url + "/v1")},
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 100 };
  const credential = { type: "oauth", access: "local-test-only", refresh: "local-test-only", expires: Date.now() + 3600000 };
  const dial = async (url, signal) => { const response = await fetch(url, { signal }); if (!response.ok) throw new Error("local probe failed"); await response.text(); };
  pi.registerProvider(createProvider({
    id: "proxy-smoke", name: "Local smoke", baseUrl: model.baseUrl, models: [model], api: openAICompletionsApi(),
    auth: {
      apiKey: {
        name: "Local test", check: async () => ({ type: "api_key", source: "local test" }),
        resolve: async ({ signal }) => { await dial(${JSON.stringify(auth.url + "/auth")}, signal); return { auth: { apiKey: "local-test-only" } }; },
      },
      oauth: {
        name: "Local OAuth test", login: async interaction => { await dial(${JSON.stringify(login.url + "/login")}, interaction.signal); return credential; },
        refresh: async (_credential, signal) => { await dial(${JSON.stringify(refresh.url + "/refresh")}, signal); return credential; },
        toAuth: async () => ({ apiKey: "local-test-only" }),
      },
    },
    fetchModels: async ({ signal }) => { await dial(${JSON.stringify(discovery.url + "/discovery")}, signal); return [model]; },
  }));
  pi.registerCommand("smoke-preflight", { handler: async (_args, ctx) => {
    const provider = ctx.modelRegistry.getProvider("proxy-smoke");
    const signal = AbortSignal.timeout(5000);
    await provider.auth.oauth.login({ signal, prompt: async () => "", notify: () => {} });
    await provider.auth.oauth.refresh(credential, signal);
    await provider.refreshModels({ allowNetwork: true, force: true, baseUrl: provider.baseUrl, signal,
      publish: async publication => { publication.update?.(); return true; },
    });
    ctx.ui.notify("smoke-footer-theme:" + JSON.stringify({
      accent: ctx.ui.theme.fg("accent", "proxy: active"),
      success: ctx.ui.theme.fg("success", "proxy: active"),
      text: "proxy: active",
      off: ctx.ui.theme.fg("dim", "proxy: off"),
    }), "info");
  } });
}
`,
  );
  await writeFile(
    join(directory, "pi-provider-proxy.json"),
    JSON.stringify({
      loopbackAlwaysDirect: false,
      default: "direct",
      failureMode: "strict",
      providers: { "proxy-smoke": { mode: "proxy", proxy: proxy.url } },
    }),
  );
  await writeFile(
    join(directory, "settings.json"),
    JSON.stringify({ retry: { enabled: false }, cacheWarming: "off" }),
  );
  const args = [
    "--offline",
    "--mode",
    "rpc",
    "--no-session",
    "--no-tools",
    "--provider",
    "proxy-smoke",
    "--model",
    "local",
    "-e",
    join(root, "dist", "index.js"),
    "-e",
    extension,
  ];
  child = spawn(
    process.env.PI_SMOKE_BIN ?? process.execPath,
    process.env.PI_SMOKE_BIN ? args : [cli, ...args],
    {
      cwd: directory,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: directory,
        PI_PROVIDER_PROXY_DISABLE: "0",
        PI_PROVIDER_PROXY_DEBUG: process.env.PI_SMOKE_DEBUG ?? "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "",
    buffer = "",
    assistant = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const uiSteps = [
    { id: "color-success", message: "/proxy status color success", expected: "success" },
    { id: "color-text", message: "/proxy status color text", expected: "text" },
    { id: "color-accent", message: "/proxy status color accent", expected: "accent" },
    { id: "color-off", message: "/proxy off", expected: "off" },
    { id: "color-on", message: "/proxy on", expected: "accent" },
  ];
  const renderedStatuses = new Map();
  let uiIndex = 0,
    latestStatus,
    expectedFooter;
  const settled = new Promise((resolveDone, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Pi RPC smoke timed out: ${stderr.slice(-3000)}`)),
      30000,
    );
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Pi exited before settling (${code}): ${stderr.slice(-3000)}`));
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.type === "response" && event.success === false) {
          clearTimeout(timer);
          reject(new Error(JSON.stringify(event)));
        }
        if (
          event.type === "extension_ui_request" &&
          event.method === "setStatus" &&
          event.statusKey === "provider-proxy"
        )
          latestStatus = event.statusText;
        if (
          event.type === "extension_ui_request" &&
          event.method === "notify" &&
          event.message?.startsWith("smoke-footer-theme:")
        )
          expectedFooter = JSON.parse(event.message.slice("smoke-footer-theme:".length));
        const completedUiStep = uiSteps[uiIndex - 1];
        if (
          event.type === "response" &&
          event.success &&
          (event.id === "preflight" || (completedUiStep !== undefined && event.id === completedUiStep.id))
        ) {
          if (completedUiStep) renderedStatuses.set(completedUiStep.id, latestStatus);
          const next = uiSteps[uiIndex++];
          child.stdin.write(
            JSON.stringify(
              next
                ? { id: next.id, type: "prompt", message: next.message }
                : { id: "smoke", type: "prompt", message: "Local integration probe" },
            ) + "\n",
          );
        }
        if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta")
          assistant += event.assistantMessageEvent.delta;
        if (event.type === "agent_settled") {
          clearTimeout(timer);
          resolveDone();
        }
      }
    });
  });
  child.stdin.write(JSON.stringify({ id: "preflight", type: "prompt", message: "/smoke-preflight" }) + "\n");
  await settled;
  assert.equal(assistant, "proxy smoke ok");
  assert.ok(expectedFooter, "real Pi theme colors must be available");
  for (const step of uiSteps)
    assert.equal(
      renderedStatuses.get(step.id),
      expectedFooter[step.expected],
      `${step.id}: footer must use the real Pi theme`,
    );
  for (const endpoint of endpoints) {
    assert.ok(
      proxy.connects.includes(new URL(endpoint.url).host),
      `operation on ${endpoint.url} must cross the proxy; diagnostics: ${stderr.slice(-6000)}`,
    );
  }
  assert.ok(target.requests.includes("/v1/chat/completions"));
  const exited = once(child, "exit");
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 10000);
  const [code] = await exited;
  clearTimeout(timer);
  assert.equal(code, 0, stderr.slice(-3000));
  process.stdout.write(
    `Pi RPC smoke passed (${process.env.PI_SMOKE_BIN ? "standalone" : "npm/Node"}): real loader, theme-colored footer, auth/login/refresh/discovery/model routes, SSE and clean shutdown\n`,
  );
} finally {
  if (child && child.exitCode === null) {
    child.stdin.end();
    child.kill();
  }
  await Promise.all([proxy.close(), ...endpoints.map((endpoint) => endpoint.close())]);
  await rm(directory, { recursive: true, force: true });
}
