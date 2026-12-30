import { describe, expect, it } from "vitest";

import { renderStatusLine } from "../src/extension/status.js";
import type { ProxyRuntime } from "../src/extension/runtime.js";
import type { InstallState } from "../src/core/install.js";
import { DEFAULT_CONFIG, type Config, type RouteRule } from "../src/core/config.js";

const INSTALLED: InstallState = { status: "installed", undiciPath: "/x/undici/index.js", affectsPi: true };
function runtime(config: Partial<Config> = {}, state: InstallState = INSTALLED): ProxyRuntime {
  return { config: { ...DEFAULT_CONFIG, ...config }, installState: () => state } as unknown as ProxyRuntime;
}
const PROXY = "http://127.0.0.1:7890";
const proxied: Record<string, RouteRule> = { "provider-a": { mode: "proxy", proxy: PROXY } };
const direct: Record<string, RouteRule> = { "provider-b": { mode: "direct" } };
const mixed = { ...direct, ...proxied };

describe("minimal proxy footer", () => {
  it("stays silent in auto mode when nothing is proxied", () => {
    expect(renderStatusLine(runtime({ providers: direct }))).toBe("");
    expect(renderStatusLine(runtime())).toBe("");
  });

  it("renders only proxy: active for proxied or mixed provider rules", () => {
    expect(renderStatusLine(runtime({ providers: proxied }))).toBe("proxy: active");
    expect(renderStatusLine(runtime({ providers: mixed }))).toBe("proxy: active");
  });

  it("keeps the legacy direct flag as visibility only, without listing any provider", () => {
    expect(renderStatusLine(runtime({ providers: direct, statusLineShowDirect: true }))).toBe(
      "proxy: active",
    );
    expect(renderStatusLine(runtime({ providers: mixed, statusLineShowDirect: true }))).toBe("proxy: active");
    expect(renderStatusLine(runtime({ statusLineShowDirect: true }))).toBe("");
  });

  it("always mode reports extension health even without proxy rules", () => {
    expect(renderStatusLine(runtime({ providers: direct, statusLine: "always" }))).toBe("proxy: active");
  });

  it("off mode always hides the badge, including errors and disabled states", () => {
    expect(renderStatusLine(runtime({ providers: mixed, statusLine: "off" }))).toBe("");
    expect(renderStatusLine(runtime({ statusLine: "off", enabled: false }))).toBe("");
    expect(
      renderStatusLine(
        runtime({ statusLine: "off" }, { status: "failed", reason: "no undici", attempts: [] }),
      ),
    ).toBe("");
  });

  it("reports the master switch without route details, even when there are no rules", () => {
    expect(renderStatusLine(runtime({ providers: proxied, enabled: false }))).toBe("proxy: off");
    expect(renderStatusLine(runtime({ enabled: false }))).toBe("proxy: off");
  });

  it("reports installation failure even without proxy rules", () => {
    expect(renderStatusLine(runtime({}, { status: "failed", reason: "no undici", attempts: [] }))).toBe(
      "proxy: error",
    );
  });

  it("does not claim active when installation is disabled or not yet installed", () => {
    const disabled: InstallState = { status: "disabled", reason: "PI_PROVIDER_PROXY_DISABLE" };
    expect(renderStatusLine(runtime({ providers: proxied }, disabled))).toBe("proxy: inactive");
    expect(renderStatusLine(runtime({ statusLine: "always" }, disabled))).toBe("proxy: inactive");
    expect(renderStatusLine(runtime({}, disabled))).toBe("");
  });

  it("recognizes default, host and operation proxy rules in auto mode", () => {
    expect(renderStatusLine(runtime({ default: { mode: "proxy", proxy: PROXY } }))).toBe("proxy: active");
    expect(renderStatusLine(runtime({ hosts: { "*.test": { mode: "proxy", proxy: PROXY } } }))).toBe(
      "proxy: active",
    );
    expect(renderStatusLine(runtime({ operations: { p: { auth: { mode: "proxy", proxy: PROXY } } } }))).toBe(
      "proxy: active",
    );
  });

  it("does not grow with provider count or reveal identifiers, endpoints or credentials", () => {
    const providers: Record<string, RouteRule> = {};
    for (let i = 0; i < 100; i += 1)
      providers[`private-provider-${i}`] = { mode: "proxy", proxy: "http://secret:password@proxy.test:7890" };
    expect(renderStatusLine(runtime({ providers }), { maxLength: 40 })).toBe("proxy: active");
  });

  it("still respects very narrow or zero-width rendering limits", () => {
    expect(renderStatusLine(runtime({ providers: proxied }), { maxLength: 8 })).toBe("proxy: …");
    expect(renderStatusLine(runtime({ providers: proxied }), { maxLength: 0 })).toBe("");
  });

  it("never adds a placeholder port for an incomplete proxy rule", () => {
    expect(renderStatusLine(runtime({ providers: { p: { mode: "proxy" } } }))).toBe("proxy: active");
  });
});
