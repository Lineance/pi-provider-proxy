/**
 * Pure routing decision: given a request host, decide direct / proxy / inherit.
 *
 * Everything here is synchronous and side-effect free so the whole rule matrix
 * is unit testable without a network or a pi process.
 */
import { proxyUrlFor, redactProxyUrl, type Config, type RouteRule } from "./config.js";
import type { Operation } from "./context.js";

export class RoutingError extends Error {
  override readonly name = "RoutingError";
}

export type Route =
  | { kind: "direct"; reason: string }
  | { kind: "proxy"; url: string; reason: string }
  | { kind: "inherit"; reason: string };

export interface ResolveContext {
  config: Config;
  /** host → every provider that uses it, built from pi's model registry. */
  hostToProviders: ReadonlyMap<string, readonly string[]>;
  provider?: string | undefined;
  operation?: Operation | undefined;
}

const IPV4_DOTTED = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** True for a canonical dotted-quad IPv4 in loopback / private / link-local space. */
function isPrivateIpv4(host: string): boolean {
  const match = IPV4_DOTTED.exec(host);
  if (match === null) return false;
  const octets = [match[1], match[2], match[3], match[4]].map((octet) => Number.parseInt(octet ?? "", 10));
  if (octets.some((octet) => !Number.isFinite(octet) || octet > 255)) return false;
  const first = octets[0] ?? 256;
  const second = octets[1] ?? 256;
  if (first === 0) return true; // "this network", includes 0.0.0.0
  if (first === 10) return true; // RFC1918
  if (first === 127) return true; // loopback
  if (first === 169 && second === 254) return true; // link-local
  if (first === 172 && second >= 16 && second <= 31) return true; // RFC1918
  if (first === 192 && second === 168) return true; // RFC1918
  if (first === 100 && second >= 64 && second <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  return false;
}

/** IPv4 inside an IPv4-mapped IPv6 address (`::ffff:…`), if the host is one. */
function mappedIpv4(host: string): string | undefined {
  if (!host.startsWith("::ffff:")) return undefined;
  const rest = host.slice("::ffff:".length);
  if (IPV4_DOTTED.test(rest)) return rest;
  const groups = rest.split(":");
  if (groups.length !== 2) return undefined;
  const high = Number.parseInt(groups[0] ?? "", 16);
  const low = Number.parseInt(groups[1] ?? "", 16);
  if (!Number.isFinite(high) || !Number.isFinite(low) || high > 0xffff || low > 0xffff) return undefined;
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

/** Lowercase, drop brackets, drop a single trailing dot. */
export function normalizeHost(host: string): string {
  let normalized = host.trim().toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) {
    normalized = normalized.slice(1, -1);
  }
  if (normalized.endsWith(".")) normalized = normalized.slice(0, -1);
  return normalized;
}

/** Loopback, link-local, RFC1918 and `.local` style names. */
export function isLocalHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (normalized === "") return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (normalized === "::1" || normalized === "::" || normalized.startsWith("fe80:")) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true; // fc00::/7 unique-local
  const mapped = mappedIpv4(normalized);
  if (mapped !== undefined) return isPrivateIpv4(mapped);
  if (normalized.endsWith(".local") || normalized.endsWith(".internal")) return true;
  // Full dotted-quad only: a public hostname that merely starts with digits
  // must not match just because it looks like a private address.
  return isPrivateIpv4(normalized);
}

/**
 * Match a host against a rule key.
 *
 * Supported forms: `api.example.com`, `*.example.com`, `*`.
 */
export function matchesPattern(host: string, pattern: string): boolean {
  const normalized = normalizeHost(host);
  const candidate = normalizeHost(pattern);
  if (candidate === "*") return true;
  if (candidate.startsWith("*.")) {
    const suffix = candidate.slice(1); // ".example.com"
    return normalized === candidate.slice(2) || normalized.endsWith(suffix);
  }
  return normalized === candidate;
}

/** Find the most specific matching key in a rule map. */
export function findRuleKey(host: string, rules: Record<string, RouteRule>): string | undefined {
  const normalized = normalizeHost(host);
  // hasOwn keeps inherited Object.prototype members (constructor, toString, …)
  // from masquerading as rules.
  if (Object.hasOwn(rules, normalized)) return normalized;

  let bestKey: string | undefined;
  for (const key of Object.keys(rules)) {
    if (!matchesPattern(normalized, key)) continue;
    if (key === "*") {
      bestKey ??= key;
      continue;
    }
    if (bestKey === undefined || key.length > bestKey.length) bestKey = key;
  }
  return bestKey;
}

function routeFromRule(rule: RouteRule, config: Config, reason: string): Route {
  switch (rule.mode) {
    case "direct":
      return { kind: "direct", reason };
    case "inherit":
      return { kind: "inherit", reason };
    case "proxy": {
      const url = proxyUrlFor(rule, config);
      if (!url) {
        if (config.failureMode === "strict") throw new RoutingError(`${reason}: proxy URL is missing`);
        return {
          kind: "inherit",
          reason: `${reason} requested proxy but no proxy URL is configured (set default.proxy or a rule proxy)`,
        };
      }
      return { kind: "proxy", url, reason };
    }
    default: {
      const exhaustive: never = rule.mode;
      return { kind: "inherit", reason: `unknown mode ${String(exhaustive)}` };
    }
  }
}

/**
 * Resolve the route for a host.
 *
 * Precedence: disabled → private/loopback guard → `hosts` rule → provider rule
 * → default rule → inherit.
 */
export function resolveRoute(host: string, context: ResolveContext): Route {
  const { config } = context;
  const normalized = normalizeHost(host);

  if (!config.enabled) return { kind: "inherit", reason: "extension disabled" };

  if (config.loopbackAlwaysDirect && isLocalHost(normalized)) {
    return { kind: "direct", reason: "private/loopback host" };
  }

  const hostKey = findRuleKey(normalized, config.hosts);
  if (hostKey !== undefined) {
    const rule = config.hosts[hostKey];
    if (rule) return routeFromRule(rule, config, `hosts[${hostKey}]`);
  }

  // A request-local provider is authoritative, including on auth/discovery hosts.
  if (context.provider !== undefined) {
    const provider = context.provider;
    const operationRule =
      context.operation === undefined ? undefined : config.operations[provider]?.[context.operation];
    if (operationRule)
      return routeFromRule(operationRule, config, `operations[${provider}].${context.operation ?? ""}`);
    const rule = Object.hasOwn(config.providers, provider) ? config.providers[provider] : undefined;
    return routeFromRule(
      rule ?? config.default,
      config,
      rule ? `providers[${provider}] (request context)` : "default (request context)",
    );
  }

  const claimants = providersForHost(normalized, context);
  if (config.failureMode === "strict" && claimants.length > 1) {
    throw new RoutingError(`ambiguous provider for ${normalized}; use a host rule or a scoped Provider call`);
  }
  // Legacy compat behaviour is retained only for unscoped requests. Diagnostics warn.
  for (const provider of providersForHost(normalized, context)) {
    if (!Object.hasOwn(config.providers, provider)) continue;
    const rule = config.providers[provider];
    if (rule) return routeFromRule(rule, config, `providers[${provider}]`);
  }

  return routeFromRule(config.default, config, "default");
}

/** Every provider that uses this host. */
export function providersForHost(host: string, context: ResolveContext): readonly string[] {
  return context.hostToProviders.get(normalizeHost(host)) ?? [];
}

/** Human readable explanation, used by `/proxy why`. */
export function explainRoute(host: string, context: ResolveContext): string[] {
  const normalized = normalizeHost(host);
  const providers = providersForHost(normalized, context);
  const route = resolveRoute(normalized, context);
  const lines = [
    `host: ${normalized}`,
    `provider: ${context.provider ?? (providers.length > 0 ? providers.join(", ") : "(unknown — no model uses this host)")}`,
    `operation: ${context.operation ?? "unscoped"}`,
    `failure policy: ${context.config.failureMode}`,
    `extension: ${context.config.enabled ? "enabled" : "disabled"}`,
    `route: ${formatRoute(route)}`,
    `reason: ${route.reason}`,
    `default: ${describeRule(context.config.default)}`,
  ];
  for (const provider of providers) {
    // Same own-property guard as resolveRoute: prototype members are not rules.
    const rule = Object.hasOwn(context.config.providers, provider)
      ? context.config.providers[provider]
      : undefined;
    lines.push(`provider rule [${provider}]: ${rule ? describeRule(rule) : "(none)"}`);
  }
  if (route.kind === "inherit") {
    lines.push(
      "inherit delegates to pi's own dispatcher: settings.httpProxy / HTTP_PROXY / HTTPS_PROXY / NO_PROXY still apply",
    );
  }
  return lines;
}

export function describeRule(rule: RouteRule): string {
  return rule.proxy === undefined ? rule.mode : `${rule.mode} via ${redactProxyUrl(rule.proxy)}`;
}

export function formatRoute(route: Route): string {
  switch (route.kind) {
    case "direct":
      return "direct";
    case "proxy":
      return `proxy ${redactProxyUrl(route.url)}`;
    case "inherit":
      return "inherit (pi global settings)";
    default: {
      const exhaustive: never = route;
      return String(exhaustive);
    }
  }
}
