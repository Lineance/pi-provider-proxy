/** Minimal footer badge. Route details belong in /proxy, not the footer. */
import type { ProxyRuntime } from "./runtime.js";

const MAX_LENGTH = 96;

export interface StatusLineOptions {
  maxLength?: number | undefined;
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
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}
