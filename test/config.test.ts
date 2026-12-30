import { describe, expect, it } from "vitest";

import {
  buildConfig,
  canonicalJson,
  DEFAULT_CONFIG,
  STATUS_LINE_COLORS,
  mergeRawConfig,
  parseConfigLayer,
  proxyUrlFor,
  redactProxyUrl,
  serializeConfig,
  serializeRawConfig,
  validateProxyUrl,
  type Config,
} from "../src/core/config.js";

describe("validateProxyUrl", () => {
  it("accepts http and https proxies", () => {
    expect(validateProxyUrl("http://127.0.0.1:7890")).toBeUndefined();
    expect(validateProxyUrl("https://proxy.example:8443")).toBeUndefined();
  });

  it("rejects socks and pac with an actionable message", () => {
    expect(validateProxyUrl("socks5://127.0.0.1:7898")).toMatch(/unsupported protocol socks5:/);
    expect(validateProxyUrl("socks5://127.0.0.1:7898")).toMatch(/mixed\/HTTP port/);
  });

  it("rejects garbage", () => {
    expect(validateProxyUrl("not a url")).toMatch(/invalid URL/);
    expect(validateProxyUrl("http://")).toMatch(/invalid URL|no host/);
  });

  it("masks credentials in invalid-URL errors", () => {
    // A credentialed URL can easily be invalid (bad port, stray space); the
    // message ends up on screen via config problems, so it must not echo it.
    const message = validateProxyUrl("http://user:pass@proxy.example:99999");
    expect(message).toMatch(/invalid URL/);
    expect(message).not.toContain("user:pass");
    expect(message).toContain("***");
  });
});

describe("canonicalJson", () => {
  it("compares structurally equal values regardless of key order", () => {
    expect(canonicalJson({ b: 1, a: { y: [2, { k: "v" }], x: null } })).toBe(
      canonicalJson({ a: { x: null, y: [2, { k: "v" }] }, b: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});

describe("parseConfigLayer", () => {
  it("accepts shorthand string rules", () => {
    const { value, issues } = parseConfigLayer({
      providers: { "provider-a": "proxy", "provider-b": "direct" },
      default: "inherit",
    });
    expect(issues).toEqual([]);
    expect(value.providers).toEqual({ "provider-a": { mode: "proxy" }, "provider-b": { mode: "direct" } });
    expect(value.default).toEqual({ mode: "inherit" });
  });

  it("accepts object rules with a proxy URL", () => {
    const { value, issues } = parseConfigLayer({
      providers: { relay: { mode: "proxy", proxy: "http://127.0.0.1:7890" } },
    });
    expect(issues).toEqual([]);
    expect(value.providers?.["relay"]).toEqual({ mode: "proxy", proxy: "http://127.0.0.1:7890" });
  });

  it("reports unknown keys with their JSON path", () => {
    const { issues } = parseConfigLayer({ providers: { a: { mode: "direct", extra: 1 } } });
    expect(issues).toEqual([{ path: "providers.a.extra", message: "unknown key" }]);
  });

  it("reports unknown modes and keeps parsing the rest", () => {
    const { value, issues } = parseConfigLayer({
      default: "nope",
      providers: { ok: "direct", bad: 42 },
    });
    expect(issues).toHaveLength(2);
    expect(issues[0]?.path).toBe("default");
    expect(issues[1]?.path).toBe("providers.bad");
    expect(value.providers).toEqual({ ok: { mode: "direct" } });
    expect(value.default).toBeUndefined();
  });

  it("rejects non-object layers without throwing", () => {
    expect(parseConfigLayer([]).issues[0]?.message).toMatch(/must contain a JSON object/);
    expect(parseConfigLayer(undefined).issues).toEqual([]);
  });

  it("validates proxy URLs inside rules", () => {
    const { issues, value } = parseConfigLayer({ default: { mode: "proxy", proxy: "socks5://127.0.0.1:1" } });
    expect(issues[0]?.path).toBe("default.proxy");
    expect(value.default).toEqual({ mode: "proxy" });
  });

  it.each(STATUS_LINE_COLORS)("accepts statusLineColor %s", (statusLineColor) => {
    expect(parseConfigLayer({ statusLineColor })).toEqual({ value: { statusLineColor }, issues: [] });
  });

  it.each(["blue", "#00aaff", "ACCENT", "", "\u001b[94m", 42, null, [], {}])(
    "rejects invalid statusLineColor %j",
    (statusLineColor) => {
      const parsed = parseConfigLayer({ statusLineColor });
      expect(parsed.value.statusLineColor).toBeUndefined();
      expect(parsed.issues).toEqual([
        { path: "statusLineColor", message: `expected ${STATUS_LINE_COLORS.join(", ")}` },
      ]);
    },
  );

  it("validates statusLine and booleans", () => {
    const { issues } = parseConfigLayer({ statusLine: "sometimes", enabled: "yes", loopbackAlwaysDirect: 1 });
    expect(issues.map((issue) => issue.path).sort()).toEqual([
      "enabled",
      "loopbackAlwaysDirect",
      "statusLine",
    ]);
  });
});

describe("buildConfig", () => {
  it("applies defaults for an empty config", () => {
    const { config } = buildConfig([{ label: "global", raw: {} }]);
    expect(config).toEqual(DEFAULT_CONFIG);
  });

  it("lets the project layer win per provider key", () => {
    const { config, layers } = buildConfig([
      { label: "global", raw: { providers: { a: "proxy", b: "direct" }, enabled: true } },
      { label: "project", raw: { providers: { b: "inherit" }, enabled: false } },
    ]);
    expect(config.providers).toEqual({ a: { mode: "proxy" }, b: { mode: "inherit" } });
    expect(config.enabled).toBe(false);
    expect(layers).toEqual(["global", "project"]);
  });

  it("defaults older configs to accent and layers color independently of visibility", () => {
    expect(buildConfig([{ label: "old", raw: { statusLine: "always" } }]).config.statusLineColor).toBe(
      "accent",
    );
    const built = buildConfig([
      { label: "global", raw: { statusLine: "always", statusLineColor: "success" } },
      { label: "project", raw: { statusLineColor: "muted" } },
    ]);
    expect(built.config.statusLine).toBe("always");
    expect(built.config.statusLineColor).toBe("muted");
    expect(built.issues).toEqual([]);
    const invalid = buildConfig([
      { label: "global", raw: { statusLineColor: "success" } },
      { label: "project", raw: { statusLineColor: "#123456" } },
    ]);
    expect(invalid.config.statusLineColor).toBe("success");
    expect(invalid.issues[0]?.path).toBe("statusLineColor");
  });

  it("prefixes issues with the layer label", () => {
    const { issues } = buildConfig([{ label: "~/.pi/agent/pi-provider-proxy.json", raw: { nope: true } }]);
    expect(issues[0]?.message).toContain("~/.pi/agent/pi-provider-proxy.json: unknown key");
  });
});

describe("mergeRawConfig", () => {
  it("keeps base keys that the override does not mention", () => {
    const merged = mergeRawConfig(
      { providers: { a: { mode: "direct" } } },
      { hosts: { "x.test": { mode: "proxy" } } },
    );
    expect(merged.providers).toEqual({ a: { mode: "direct" } });
    expect(merged.hosts).toEqual({ "x.test": { mode: "proxy" } });
  });
});

describe("proxyUrlFor", () => {
  const config: Config = { ...DEFAULT_CONFIG, default: { mode: "proxy", proxy: "http://127.0.0.1:7890" } };

  it("prefers the rule proxy", () => {
    expect(proxyUrlFor({ mode: "proxy", proxy: "http://127.0.0.1:1" }, config)).toBe("http://127.0.0.1:1");
  });

  it("falls back to the default proxy", () => {
    expect(proxyUrlFor({ mode: "proxy" }, config)).toBe("http://127.0.0.1:7890");
  });
});

describe("redactProxyUrl", () => {
  it("masks embedded credentials but keeps plain URLs untouched", () => {
    expect(redactProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(redactProxyUrl("http://user:pass@proxy.example:8080")).toBe("http://***:***@proxy.example:8080/");
    expect(redactProxyUrl("http://user@proxy.example:8080")).toBe("http://***@proxy.example:8080/");
    expect(redactProxyUrl("https://proxy.example:8443/path")).toBe("https://proxy.example:8443/path");
  });

  it("falls back to a regex mask for non-URL input", () => {
    expect(redactProxyUrl("//user:pass@host:1")).toBe("//***@host:1");
  });
});

describe("projectAccess parsing", () => {
  it("honours projectAccess in layers that allow it", () => {
    const { value, issues } = parseConfigLayer(
      { projectAccess: { "/work/repo": "allow", "/work/other": "deny", "/bad": "maybe" } },
      "global",
      { allowProjectAccess: true },
    );
    expect(issues.map((issue) => issue.path)).toEqual(["projectAccess./bad"]);
    expect(value.projectAccess).toEqual({ "/work/repo": "allow", "/work/other": "deny" });
  });

  it("rejects projectAccess where it is not allowed (projects cannot self-allow)", () => {
    const { value, issues } = parseConfigLayer({ projectAccess: { "/work/repo": "allow" } }, "project");
    expect(value.projectAccess).toBeUndefined();
    expect(issues[0]?.path).toBe("projectAccess");
    expect(issues[0]?.message).toMatch(/only honoured in the global layer/);
  });

  it("rejects rule keys that collide with Object.prototype members", () => {
    const { value, issues } = parseConfigLayer(
      { hosts: { constructor: "direct", toString: "proxy", normal: "direct" } },
      "global",
    );
    expect(Object.keys(value.hosts ?? {})).toEqual(["normal"]);
    expect(issues.map((issue) => issue.path)).toEqual(["hosts.constructor", "hosts.toString"]);
  });

  it("keeps projectAccess through buildConfig when the global layer allows it", () => {
    const built = buildConfig([
      { label: "global", raw: { projectAccess: { "/work/repo": "allow" } }, allowProjectAccess: true },
    ]);
    expect(built.issues).toEqual([]);
    expect(built.config.projectAccess).toEqual({ "/work/repo": "allow" });
  });
});

describe("serializeRawConfig", () => {
  it("writes only the values a layer actually has, sorted", () => {
    const body = serializeRawConfig({
      enabled: false,
      providers: { b: { mode: "direct" }, a: { mode: "proxy", proxy: "http://127.0.0.1:7890" } },
      hosts: { "z.test": { mode: "direct" }, "a.test": { mode: "direct" } },
      projectAccess: { "/b": "deny", "/a": "allow" },
    });
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["$schema", "enabled", "providers", "hosts", "projectAccess"]);
    expect(Object.keys(parsed["providers"] as object)).toEqual(["a", "b"]);
    expect(Object.keys(parsed["hosts"] as object)).toEqual(["a.test", "z.test"]);
    expect(Object.keys(parsed["projectAccess"] as object)).toEqual(["/a", "/b"]);
  });

  it("round-trips an explicit color without adding inherited/default values", () => {
    const raw = { statusLineColor: "dim" as const };
    const serialized = JSON.parse(serializeRawConfig(raw)) as Record<string, unknown>;
    expect(serialized).toEqual({
      $schema: "https://unpkg.com/pi-provider-proxy/schema.json",
      statusLineColor: "dim",
    });
    expect(parseConfigLayer(serialized)).toEqual({ value: raw, issues: [] });
  });

  it("omits everything for an empty layer except the schema pointer", () => {
    const body = serializeRawConfig({});
    expect(JSON.parse(body)).toEqual({ $schema: "https://unpkg.com/pi-provider-proxy/schema.json" });
  });
});

describe("serializeConfig", () => {
  it("round-trips through parseConfigLayer", () => {
    const config: Config = {
      ...DEFAULT_CONFIG,
      statusLineColor: "warning",
      providers: { b: { mode: "direct" }, a: { mode: "proxy", proxy: "http://127.0.0.1:7890" } },
      hosts: { "*.internal.test": { mode: "direct" } },
    };

    const body = serializeConfig(config);
    expect(body).toContain('"$schema"');
    // providers are sorted for stable diffs
    expect(body.indexOf('"a"')).toBeLessThan(body.indexOf('"b"'));

    const { value, issues } = parseConfigLayer(JSON.parse(body));
    expect(issues).toEqual([]);
    expect(value.providers).toEqual({
      a: { mode: "proxy", proxy: "http://127.0.0.1:7890" },
      b: { mode: "direct" },
    });
    expect(value.default).toEqual({ mode: "inherit" });
    expect(value.statusLineColor).toBe("warning");
    expect(value.hosts).toEqual({ "*.internal.test": { mode: "direct" } });
  });

  it("omits empty maps", () => {
    expect(serializeConfig(DEFAULT_CONFIG)).not.toContain('"providers"');
  });
});
