import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";

import { buildConfig, parseConfigLayer, serializeConfig } from "../src/core/config.js";
import type { RequestScope } from "../src/core/context.js";
import { resolveRoute } from "../src/core/resolve.js";
import { prepareSdkOptions } from "../src/core/sdk.js";

const PROXY = "http://127.0.0.1:7890";
function scoped(raw: unknown, operation: RequestScope["operation"] = "chat"): RequestScope {
  return {
    provider: "a",
    operation,
    generation: 1,
    policy: {
      config: buildConfig([{ label: "test", raw }]).config,
      hostToProviders: new Map([["shared.test", ["a", "b"]]]),
      provider: "a",
      operation,
    },
  };
}
afterEach(() => vi.unstubAllEnvs());

describe("request-local routing", () => {
  it("routes shared hosts by actual provider, not catalog order", () => {
    const a = scoped({ providers: { a: { mode: "proxy", proxy: PROXY }, b: "direct" } });
    expect(resolveRoute("shared.test", a.policy).kind).toBe("proxy");
    expect(resolveRoute("shared.test", { ...a.policy, provider: "b" }).kind).toBe("direct");
    expect(resolveRoute("auth.other.test", a.policy).kind).toBe("proxy");
  });
  it("does not borrow another provider's rule when the scoped provider has none", () => {
    const a = scoped({ providers: { b: "proxy" }, default: "direct" });
    expect(resolveRoute("shared.test", a.policy).kind).toBe("direct");
  });
  it("honors private guards, host rules, operation rules, provider, then default", () => {
    const a = scoped(
      {
        providers: { a: { mode: "proxy", proxy: PROXY } },
        operations: { a: { auth: "direct" } },
        hosts: { "forced.test": "inherit" },
      },
      "auth",
    );
    expect(resolveRoute("127.0.0.1", a.policy).reason).toBe("private/loopback host");
    expect(resolveRoute("forced.test", a.policy).kind).toBe("inherit");
    expect(resolveRoute("auth.test", a.policy).kind).toBe("direct");
    expect(resolveRoute("api.test", { ...a.policy, operation: "chat" }).kind).toBe("proxy");
  });
  it("blocks unscoped ambiguity and missing proxy URLs in strict mode", () => {
    const a = scoped({ failureMode: "strict", providers: { a: "proxy" } });
    expect(() => resolveRoute("api.test", a.policy)).toThrow("proxy URL is missing");
    expect(() =>
      resolveRoute("shared.test", { config: a.policy.config, hostToProviders: a.policy.hostToProviders }),
    ).toThrow("ambiguous");
  });
  it("merges operation rules per provider/operation and round-trips new settings", () => {
    const config = buildConfig([
      {
        label: "global",
        raw: {
          operations: { a: { auth: "direct", image: "inherit" } },
          failureMode: "strict",
          nodeHttp: true,
        },
      },
      { label: "project", raw: { operations: { a: { image: { mode: "proxy", proxy: PROXY } } } } },
    ]).config;
    expect(config.operations["a"]?.auth).toEqual({ mode: "direct" });
    const roundtrip = buildConfig([{ label: "roundtrip", raw: JSON.parse(serializeConfig(config)) }]);
    expect(roundtrip.issues).toEqual([]);
    expect(roundtrip.config).toEqual(config);
  });
  it("validates bad operation rules and prototype keys", () => {
    const parsed = parseConfigLayer(
      JSON.parse(
        '{"nodeHttp":"yes","failureMode":"bad","operations":{"__proto__":{"auth":"direct"},"a":{"oops":"direct","auth":"sideways"}}}',
      ),
    );
    expect(parsed.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "nodeHttp",
        "failureMode",
        "operations.__proto__",
        "operations.a.oops",
        "operations.a.auth",
      ]),
    );
  });
});

describe("request-scoped SDK options", () => {
  const model = { api: "bedrock-converse-stream", baseUrl: "https://runtime.test" };
  it("overrides ambient proxy and NO_PROXY without changing process.env or caller options", () => {
    vi.stubEnv("HTTPS_PROXY", "http://ambient.test:8888");
    vi.stubEnv("no_proxy", "*");
    const input = {
      env: { AWS_PROFILE: "profile", http_proxy: "http://old.test" },
      signal: AbortSignal.timeout(1000),
    };
    const snapshot = { ...input.env };
    const output = prepareSdkOptions(
      model,
      input,
      scoped({ providers: { a: { mode: "proxy", proxy: PROXY } } }),
    ) as typeof input;
    expect(output).not.toBe(input);
    expect(input.env).toEqual(snapshot);
    expect(output.signal).toBe(input.signal);
    expect(output.env.AWS_PROFILE).toBe("profile");
    expect(resolveHttpProxyUrlForTarget(model.baseUrl, output.env)?.href).toBe(PROXY + "/");
    expect(process.env["HTTPS_PROXY"]).toBe("http://ambient.test:8888");
  });
  it("forces direct despite uppercase/lowercase and ALL_PROXY fallbacks", () => {
    vi.stubEnv("http_proxy", PROXY);
    vi.stubEnv("HTTPS_PROXY", PROXY);
    vi.stubEnv("ALL_PROXY", PROXY);
    const output = prepareSdkOptions(model, {}, scoped({ providers: { a: "direct" } })) as {
      env: Record<string, string>;
    };
    expect(resolveHttpProxyUrlForTarget(model.baseUrl, output.env)).toBeUndefined();
  });
  it("preserves inherit and unrelated provider options by identity", () => {
    const input = { env: { TEST: "value" } };
    expect(prepareSdkOptions(model, input, scoped({}))).toBe(input);
    expect(
      prepareSdkOptions({ ...model, api: "openai-responses" }, input, scoped({ providers: { a: "direct" } })),
    ).toBe(input);
  });
  it("uses the same env adapter for Codex and rejects unsupported strict Bedrock guarantees", () => {
    const settings = { failureMode: "strict", providers: { a: { mode: "proxy", proxy: PROXY } } };
    expect(() => prepareSdkOptions(model, {}, scoped(settings))).toThrow("nodeHttp=true");
    expect(() => prepareSdkOptions(model, {}, scoped({ ...settings, nodeHttp: true }))).not.toThrow();
    const output = prepareSdkOptions({ ...model, api: "openai-codex-responses" }, {}, scoped(settings)) as {
      env: Record<string, string>;
    };
    expect(output.env["https_proxy"]).toBe(PROXY);
  });
});
