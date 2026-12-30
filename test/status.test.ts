import { describe, expect, it, vi } from "vitest";

import { renderStatusLine } from "../src/extension/status.js";
import type { ProxyRuntime } from "../src/extension/runtime.js";
import type { InstallState } from "../src/core/install.js";
import { DEFAULT_CONFIG, STATUS_LINE_COLORS, type Config, type RouteRule } from "../src/core/config.js";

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

  it("uses the accent theme token for active by default", () => {
    const fg = vi.fn((color: string, text: string) => `[${color}]${text}`);
    expect(renderStatusLine(runtime({ providers: proxied }), { theme: { fg } })).toBe(
      "[accent]proxy: active",
    );
    expect(fg).toHaveBeenCalledExactlyOnceWith("accent", "proxy: active");
  });

  it.each(STATUS_LINE_COLORS)("supports active color %s without changing state colors", (color) => {
    const fg = vi.fn((token: string, text: string) => `[${token}]${text}`);
    const options = { theme: { fg } };
    expect(renderStatusLine(runtime({ statusLine: "always", statusLineColor: color }), options)).toBe(
      color === "text" ? "proxy: active" : `[${color}]proxy: active`,
    );
    if (color === "text") expect(fg).not.toHaveBeenCalled();
    expect(renderStatusLine(runtime({ enabled: false, statusLineColor: color }), options)).toBe(
      "[dim]proxy: off",
    );
    expect(
      renderStatusLine(
        runtime({ statusLine: "always", statusLineColor: color }, { status: "disabled", reason: "disabled" }),
        options,
      ),
    ).toBe("[dim]proxy: inactive");
    expect(
      renderStatusLine(
        runtime({ statusLineColor: color }, { status: "failed", reason: "failure", attempts: [] }),
        options,
      ),
    ).toBe("[error]proxy: error");
  });

  it("does not color hidden or zero-width badges", () => {
    const fg = vi.fn((_color: string, text: string) => text);
    expect(renderStatusLine(runtime(), { theme: { fg } })).toBe("");
    expect(renderStatusLine(runtime({ statusLine: "off", enabled: false }), { theme: { fg } })).toBe("");
    expect(renderStatusLine(runtime({ statusLine: "always" }), { theme: { fg }, maxLength: 0 })).toBe("");
    expect(fg).not.toHaveBeenCalled();
  });

  it("truncates visible text before adding intact ANSI color sequences", () => {
    const fg = vi.fn((_color: string, text: string) => `\u001b[94m${text}\u001b[39m`);
    expect(renderStatusLine(runtime({ statusLine: "always" }), { theme: { fg }, maxLength: 8 })).toBe(
      "\u001b[94mproxy: …\u001b[39m",
    );
    expect(fg).toHaveBeenCalledExactlyOnceWith("accent", "proxy: …");
  });

  it("falls back to plain text if theme coloring fails", () => {
    const fg = () => {
      throw new Error("theme unavailable");
    };
    expect(renderStatusLine(runtime({ statusLine: "always" }), { theme: { fg } })).toBe("proxy: active");
  });

  it("uses the current theme at each render rather than caching colored text", () => {
    let palette = "first";
    const theme = { fg: (_color: string, text: string) => `${palette}:${text}` };
    const state = runtime({ statusLine: "always" });
    expect(renderStatusLine(state, { theme })).toBe("first:proxy: active");
    palette = "second";
    expect(renderStatusLine(state, { theme })).toBe("second:proxy: active");
    expect(renderStatusLine(state)).toBe("proxy: active");
  });

  it("never adds a placeholder port for an incomplete proxy rule", () => {
    expect(renderStatusLine(runtime({ providers: { p: { mode: "proxy" } } }))).toBe("proxy: active");
  });
});
