/** Minimal footer badge. Route details belong in /proxy, not the footer. */
import type { StatusLineColor } from "../core/config.js";
import type { ProxyRuntime } from "./runtime.js";

const MAX_LENGTH = 96;

export interface StatusLineTheme {
  fg(color: StatusLineColor, text: string): string;
}

export interface StatusLineOptions {
  maxLength?: number | undefined;
  /** Omit for plain diagnostics. Only the footer passes the host theme. */
  theme?: StatusLineTheme | undefined;
}

export function renderStatusLine(runtime: ProxyRuntime, options: StatusLineOptions = {}): string {
  const config = runtime.config;
  if (config.statusLine === "off") return "";

  const install = runtime.installState();
  const explicitRules = [config.providers, config.hosts, ...Object.values(config.operations)].flatMap(
    (group) => Object.values(group),
  );
  const hasProxy = config.default.mode === "proxy" || explicitRules.some((rule) => rule.mode === "proxy");
  // Retain the old flag as an auto-visibility trigger, never as a detail toggle.
  const legacyVisibility = config.statusLineShowDirect && explicitRules.length > 0;
  if (
    config.statusLine === "auto" &&
    config.enabled &&
    install.status !== "failed" &&
    !hasProxy &&
    !legacyVisibility
  )
    return "";

  const state = !config.enabled
    ? "off"
    : install.status === "failed"
      ? "error"
      : install.status === "installed"
        ? "active"
        : "inactive";
  const text = `proxy: ${state}`;
  const maxLength = options.maxLength ?? MAX_LENGTH;
  if (maxLength <= 0) return "";
  // Truncate visible text first, never an ANSI sequence produced by the theme.
  const visible = text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  const color = state === "active" ? config.statusLineColor : state === "error" ? "error" : "dim";
  if (color === "text" || options.theme === undefined) return visible;
  try {
    return options.theme.fg(color, visible);
  } catch {
    // A missing/unsupported theme must not hide a useful status badge.
    return visible;
  }
}
