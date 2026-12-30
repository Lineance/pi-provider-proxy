/**
 * Configuration model + validation for pi-provider-proxy.
 *
 * Zero dependencies on purpose: the validation errors are part of the UX
 * (`/proxy` prints them with a JSON path), so they are hand written instead of
 * delegated to a schema library.
 */

export type ProviderMode = "inherit" | "direct" | "proxy";

export type StatusLineMode = "auto" | "always" | "off";
export const STATUS_LINE_COLORS = ["accent", "dim", "muted", "success", "warning", "error", "text"] as const;
export type StatusLineColor = (typeof STATUS_LINE_COLORS)[number];

export function isStatusLineColor(value: unknown): value is StatusLineColor {
  return typeof value === "string" && (STATUS_LINE_COLORS as readonly string[]).includes(value);
}
export type FailureMode = "compat" | "strict";
export type OperationRules = Partial<
  Record<"chat" | "image" | "classifier" | "deferred" | "auth" | "discovery" | "probe", RouteRule>
>;

/** Whether a project directory may load its own config layer. */
export type ProjectAccess = "allow" | "deny";

/** One routing rule. */
export interface RouteRule {
  mode: ProviderMode;
  /** Proxy URL, required when `mode` is `"proxy"` unless a default proxy exists. */
  proxy?: string;
}

/** Fully resolved configuration (defaults applied). */
export interface Config {
  enabled: boolean;
  default: RouteRule;
  providers: Record<string, RouteRule>;
  hosts: Record<string, RouteRule>;
  loopbackAlwaysDirect: boolean;
  statusLine: StatusLineMode;
  /** Active badge theme token; off/inactive stay dim and errors keep their error color. */
  statusLineColor: StatusLineColor;
  /** Legacy auto-visibility trigger for direct/inherit rules; the footer stays minimal. */
  statusLineShowDirect: boolean;
  /** Project directories allowed/denied to load their own layer. Global layer only. */
  projectAccess: Record<string, ProjectAccess>;
  /** strict rejects ambiguous routes and local routing/agent failures. Not a network sandbox. */
  failureMode: FailureMode;
  /** Opt-in bridge for scoped node:http(s) clients such as Google ADC. */
  nodeHttp: boolean;
  operations: Record<string, OperationRules>;
}

/** Layer value: what a single config file says, before defaults. */
export interface RawConfig {
  enabled?: boolean;
  default?: RouteRule;
  providers?: Record<string, RouteRule>;
  hosts?: Record<string, RouteRule>;
  loopbackAlwaysDirect?: boolean;
  statusLine?: StatusLineMode;
  statusLineColor?: StatusLineColor;
  statusLineShowDirect?: boolean;
  projectAccess?: Record<string, ProjectAccess>;
  failureMode?: FailureMode;
  nodeHttp?: boolean;
  operations?: Record<string, OperationRules>;
}

/** A validation problem, addressed at its JSON path. */
export interface ConfigIssue {
  /** JSON path inside the file, e.g. `providers.provider-a.mode`. */
  path: string;
  message: string;
}

export interface ParsedLayer {
  value: RawConfig;
  issues: ConfigIssue[];
}

export const DEFAULT_CONFIG: Config = {
  enabled: true,
  default: { mode: "inherit" },
  providers: {},
  hosts: {},
  loopbackAlwaysDirect: true,
  statusLine: "auto",
  statusLineColor: "accent",
  statusLineShowDirect: false,
  projectAccess: {},
  failureMode: "compat",
  nodeHttp: false,
  operations: {},
};

const MODES: readonly ProviderMode[] = ["inherit", "direct", "proxy"];
const STATUS_LINE_MODES: readonly StatusLineMode[] = ["auto", "always", "off"];

const TOP_LEVEL_KEYS = new Set([
  "$schema",
  "enabled",
  "default",
  "providers",
  "hosts",
  "loopbackAlwaysDirect",
  "statusLine",
  "statusLineColor",
  "statusLineShowDirect",
  "projectAccess",
  "failureMode",
  "nodeHttp",
  "operations",
]);

const RULE_KEYS = new Set(["mode", "proxy"]);

/**
 * Object.prototype own keys. A rule map key that collides with one of these
 * would resolve to an inherited value instead of the stored rule, so rule maps
 * reject them explicitly instead of misbehaving later.
 */
const RESERVED_RULE_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a proxy URL.
 *
 * All adapters in this extension support HTTP(S) proxies. Clash /
 * mihomo `mixed-port` speaks HTTP, so this covers the common local setup while
 * failing loudly (instead of silently) for `socks5://`.
 */
export function validateProxyUrl(value: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // The message can end up on screen (config problems in /proxy and the
    // session_start warning), so it must not echo credentials back.
    return `invalid URL: ${redactProxyUrl(value)}`;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `unsupported protocol ${parsed.protocol} — this extension supports http:// and https:// proxies only; use your client's mixed/HTTP port (e.g. Clash mihomo mixed-port 7890)`;
  }
  if (!parsed.hostname) return "proxy URL has no host";
  return undefined;
}

/**
 * Proxy URL safe for display and logs: userinfo credentials are masked.
 *
 * Proxy URLs may embed credentials (`http://user:pass@proxy:8080`); everything
 * that renders a rule or logs a route goes through here so those credentials
 * never reach the screen, the stats table or stderr.
 */
export function redactProxyUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.username === "" && url.password === "") return value;
    if (url.username !== "") url.username = "***";
    if (url.password !== "") url.password = "***";
    return url.toString();
  } catch {
    return value.replace(/\/\/[^@/]+@/g, "//***@");
  }
}

function parseRule(value: unknown, path: string, issues: ConfigIssue[]): RouteRule | undefined {
  if (typeof value === "string") {
    if (!MODES.includes(value as ProviderMode)) {
      issues.push({
        path,
        message: `unknown mode ${JSON.stringify(value)}; expected inherit, direct or proxy`,
      });
      return undefined;
    }
    return { mode: value as ProviderMode };
  }

  if (!isPlainObject(value)) {
    issues.push({
      path,
      message: `expected "inherit" | "direct" | "proxy" or an object with { mode, proxy }`,
    });
    return undefined;
  }

  for (const key of Object.keys(value)) {
    if (!RULE_KEYS.has(key)) issues.push({ path: `${path}.${key}`, message: "unknown key" });
  }

  const mode = value["mode"];
  if (typeof mode !== "string" || !MODES.includes(mode as ProviderMode)) {
    issues.push({
      path: `${path}.mode`,
      message: `expected inherit, direct or proxy (got ${JSON.stringify(mode)})`,
    });
    return undefined;
  }

  const rule: RouteRule = { mode: mode as ProviderMode };
  const rawProxy = value["proxy"];
  if (rawProxy === undefined) return rule;

  if (typeof rawProxy !== "string") {
    issues.push({ path: `${path}.proxy`, message: "expected a proxy URL string" });
    return rule;
  }
  const problem = validateProxyUrl(rawProxy);
  if (problem) {
    issues.push({ path: `${path}.proxy`, message: problem });
    return rule;
  }
  rule.proxy = rawProxy;
  return rule;
}

function parseRuleMap(value: unknown, path: string, issues: ConfigIssue[]): Record<string, RouteRule> {
  const result: Record<string, RouteRule> = {};
  if (value === undefined) return result;
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected an object mapping provider/host names to rules" });
    return result;
  }
  for (const [key, rawRule] of Object.entries(value)) {
    if (key === "__proto__" || RESERVED_RULE_KEYS.has(key)) {
      issues.push({
        path: `${path}.${key}`,
        message: "reserved key — hosts and provider ids may not collide with Object.prototype members",
      });
      continue;
    }
    const rule = parseRule(rawRule, `${path}.${key}`, issues);
    if (rule) result[key] = rule;
  }
  return result;
}

function parseProjectAccess(
  value: unknown,
  path: string,
  issues: ConfigIssue[],
): Record<string, ProjectAccess> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected an object mapping project directories to allow|deny" });
    return undefined;
  }
  const result: Record<string, ProjectAccess> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== "allow" && entry !== "deny") {
      issues.push({
        path: `${path}.${key}`,
        message: `expected "allow" or "deny" (got ${JSON.stringify(entry)})`,
      });
      continue;
    }
    result[key] = entry;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export interface ParseLayerOptions {
  /**
   * Whether `projectAccess` is honoured in this layer. Only the global layer
   * may grant or revoke project access; a project config must never be able to
   * allowlist itself, so other layers get the key rejected with an issue.
   */
  allowProjectAccess?: boolean;
}

/** Parse one config layer, collecting every problem instead of throwing. */
export function parseConfigLayer(
  raw: unknown,
  label = "config",
  options: ParseLayerOptions = {},
): ParsedLayer {
  const issues: ConfigIssue[] = [];
  const value: RawConfig = {};

  if (raw === undefined || raw === null) return { value, issues };
  if (!isPlainObject(raw)) {
    issues.push({ path: "", message: `${label} must contain a JSON object` });
    return { value, issues };
  }

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_KEYS.has(key)) issues.push({ path: key, message: "unknown key" });
  }

  if (raw["enabled"] !== undefined) {
    if (typeof raw["enabled"] !== "boolean") {
      issues.push({ path: "enabled", message: "expected a boolean" });
    } else {
      value.enabled = raw["enabled"];
    }
  }

  if (raw["loopbackAlwaysDirect"] !== undefined) {
    if (typeof raw["loopbackAlwaysDirect"] !== "boolean") {
      issues.push({ path: "loopbackAlwaysDirect", message: "expected a boolean" });
    } else {
      value.loopbackAlwaysDirect = raw["loopbackAlwaysDirect"];
    }
  }

  if (raw["statusLineShowDirect"] !== undefined) {
    if (typeof raw["statusLineShowDirect"] !== "boolean") {
      issues.push({ path: "statusLineShowDirect", message: "expected a boolean" });
    } else {
      value.statusLineShowDirect = raw["statusLineShowDirect"];
    }
  }

  if (raw["statusLine"] !== undefined) {
    const statusLine = raw["statusLine"];
    if (typeof statusLine !== "string" || !STATUS_LINE_MODES.includes(statusLine as StatusLineMode)) {
      issues.push({ path: "statusLine", message: "expected auto, always or off" });
    } else {
      value.statusLine = statusLine as StatusLineMode;
    }
  }

  if (raw["statusLineColor"] !== undefined) {
    if (isStatusLineColor(raw["statusLineColor"])) value.statusLineColor = raw["statusLineColor"];
    else issues.push({ path: "statusLineColor", message: `expected ${STATUS_LINE_COLORS.join(", ")}` });
  }

  if (raw["failureMode"] !== undefined) {
    if (raw["failureMode"] === "compat" || raw["failureMode"] === "strict")
      value.failureMode = raw["failureMode"];
    else issues.push({ path: "failureMode", message: "expected compat or strict" });
  }
  if (raw["nodeHttp"] !== undefined) {
    if (typeof raw["nodeHttp"] === "boolean") value.nodeHttp = raw["nodeHttp"];
    else issues.push({ path: "nodeHttp", message: "expected a boolean" });
  }
  if (raw["operations"] !== undefined) {
    const operations: Record<string, OperationRules> = {};
    if (!isPlainObject(raw["operations"]))
      issues.push({ path: "operations", message: "expected provider → operation → rule" });
    else
      for (const [provider, entries] of Object.entries(raw["operations"])) {
        if (RESERVED_RULE_KEYS.has(provider)) {
          issues.push({ path: `operations.${provider}`, message: "reserved provider key" });
          continue;
        }
        const rules: OperationRules = {};
        if (!isPlainObject(entries)) {
          issues.push({ path: `operations.${provider}`, message: "expected operation rules" });
          continue;
        }
        for (const [operation, entry] of Object.entries(entries)) {
          if (
            !["chat", "image", "classifier", "deferred", "auth", "discovery", "probe"].includes(operation)
          ) {
            issues.push({ path: `operations.${provider}.${operation}`, message: "unknown operation" });
            continue;
          }
          const rule = parseRule(entry, `operations.${provider}.${operation}`, issues);
          if (rule) rules[operation as keyof OperationRules] = rule;
        }
        operations[provider] = rules;
      }
    value.operations = operations;
  }

  if (raw["default"] !== undefined) {
    const rule = parseRule(raw["default"], "default", issues);
    if (rule) value.default = rule;
  }

  const providers = parseRuleMap(raw["providers"], "providers", issues);
  if (Object.keys(providers).length > 0) value.providers = providers;

  const hosts = parseRuleMap(raw["hosts"], "hosts", issues);
  if (Object.keys(hosts).length > 0) value.hosts = hosts;

  if (raw["projectAccess"] !== undefined) {
    if (options.allowProjectAccess === true) {
      const access = parseProjectAccess(raw["projectAccess"], "projectAccess", issues);
      if (access !== undefined) value.projectAccess = access;
    } else {
      issues.push({
        path: "projectAccess",
        message: "only honoured in the global layer — ignored here",
      });
    }
  }

  return { value, issues };
}

/** Merge later layers over earlier ones, per provider/host key. */
export function mergeRawConfig(base: RawConfig, override: RawConfig): RawConfig {
  const merged: RawConfig = { ...base, ...override };
  const providers = { ...base.providers, ...override.providers };
  const hosts = { ...base.hosts, ...override.hosts };
  const projectAccess = { ...base.projectAccess, ...override.projectAccess };
  if (base.operations !== undefined || override.operations !== undefined) {
    merged.operations = { ...base.operations };
    for (const [provider, rules] of Object.entries(override.operations ?? {})) {
      merged.operations[provider] = { ...base.operations?.[provider], ...rules };
    }
  }
  if (Object.keys(providers).length > 0) merged.providers = providers;
  if (Object.keys(hosts).length > 0) merged.hosts = hosts;
  if (Object.keys(projectAccess).length > 0) merged.projectAccess = projectAccess;
  return merged;
}

function withDefaults(raw: RawConfig): Config {
  return {
    enabled: raw.enabled ?? DEFAULT_CONFIG.enabled,
    default: raw.default ?? DEFAULT_CONFIG.default,
    providers: raw.providers ?? {},
    hosts: raw.hosts ?? {},
    loopbackAlwaysDirect: raw.loopbackAlwaysDirect ?? DEFAULT_CONFIG.loopbackAlwaysDirect,
    statusLine: raw.statusLine ?? DEFAULT_CONFIG.statusLine,
    statusLineColor: raw.statusLineColor ?? DEFAULT_CONFIG.statusLineColor,
    statusLineShowDirect: raw.statusLineShowDirect ?? DEFAULT_CONFIG.statusLineShowDirect,
    projectAccess: raw.projectAccess ?? {},
    failureMode: raw.failureMode ?? DEFAULT_CONFIG.failureMode,
    nodeHttp: raw.nodeHttp ?? DEFAULT_CONFIG.nodeHttp,
    operations: raw.operations ?? {},
  };
}

export interface ConfigLayer {
  /** File path or logical name, used in issue messages. */
  label: string;
  raw: unknown;
  /** Honour `projectAccess` in this layer (only the global layer should). */
  allowProjectAccess?: boolean;
}

export interface ConfigBuildResult {
  config: Config;
  issues: ConfigIssue[];
  /** Layers that contributed at least one value. */
  layers: string[];
}

/** Validate every layer, then merge them in order (later wins). */
export function buildConfig(layers: readonly ConfigLayer[]): ConfigBuildResult {
  const issues: ConfigIssue[] = [];
  const contributing: string[] = [];
  let merged: RawConfig = {};

  for (const layer of layers) {
    const parsed = parseConfigLayer(layer.raw, layer.label, {
      ...(layer.allowProjectAccess === true ? { allowProjectAccess: true } : {}),
    });
    for (const issue of parsed.issues) {
      issues.push({ path: issue.path, message: `${layer.label}: ${issue.message}` });
    }
    if (Object.keys(parsed.value).length > 0) contributing.push(layer.label);
    merged = mergeRawConfig(merged, parsed.value);
  }

  return { config: withDefaults(merged), issues, layers: contributing };
}

/** Serialize one layer's raw values back to a file body (unset fields and empty maps omitted). */
export function serializeRawConfig(raw: RawConfig): string {
  const body: Record<string, unknown> = { $schema: "https://unpkg.com/pi-provider-proxy/schema.json" };
  if (raw.enabled !== undefined) body["enabled"] = raw.enabled;
  if (raw.failureMode !== undefined) body["failureMode"] = raw.failureMode;
  if (raw.nodeHttp !== undefined) body["nodeHttp"] = raw.nodeHttp;
  if (raw.operations !== undefined && Object.keys(raw.operations).length > 0) {
    body["operations"] = Object.fromEntries(
      sortedEntries(raw.operations).map(([provider, rules]) => [
        provider,
        Object.fromEntries(sortedEntries(rules).map(([operation, rule]) => [operation, serializeRule(rule)])),
      ]),
    );
  }
  if (raw.default !== undefined) body["default"] = serializeRule(raw.default);
  if (raw.loopbackAlwaysDirect !== undefined) body["loopbackAlwaysDirect"] = raw.loopbackAlwaysDirect;
  if (raw.statusLine !== undefined) body["statusLine"] = raw.statusLine;
  if (raw.statusLineColor !== undefined) body["statusLineColor"] = raw.statusLineColor;
  if (raw.statusLineShowDirect !== undefined) body["statusLineShowDirect"] = raw.statusLineShowDirect;
  const providers = sortedEntries(raw.providers);
  if (providers.length > 0) {
    body["providers"] = Object.fromEntries(providers.map(([key, rule]) => [key, serializeRule(rule)]));
  }
  const hosts = sortedEntries(raw.hosts);
  if (hosts.length > 0) body["hosts"] = Object.fromEntries(hosts);
  const access = sortedEntries(raw.projectAccess);
  if (access.length > 0) body["projectAccess"] = Object.fromEntries(access);
  return `${JSON.stringify(body, null, 2)}\n`;
}

function sortedEntries<K extends string, V>(record: Record<string, V> | undefined): [K, V][] {
  if (record === undefined) return [];
  return Object.entries(record).sort(([a], [b]) => a.localeCompare(b)) as [K, V][];
}

/** Serialize a resolved config back to a file body (defaults and empty maps omitted). */
export function serializeConfig(config: Config): string {
  return serializeRawConfig({
    enabled: config.enabled,
    default: config.default,
    providers: config.providers,
    hosts: config.hosts,
    loopbackAlwaysDirect: config.loopbackAlwaysDirect,
    statusLine: config.statusLine,
    statusLineColor: config.statusLineColor,
    statusLineShowDirect: config.statusLineShowDirect,
    projectAccess: config.projectAccess,
    failureMode: config.failureMode,
    nodeHttp: config.nodeHttp,
    operations: config.operations,
  });
}

/** Serialize a value with sorted object keys so structurally equal values compare equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",");
    return `{${entries}}`;
  }
  return JSON.stringify(value);
}

function serializeRule(rule: RouteRule): unknown {
  return rule.proxy === undefined ? rule.mode : { mode: rule.mode, proxy: rule.proxy };
}

/** Effective proxy URL for a rule, taking the default rule into account. */
export function proxyUrlFor(rule: RouteRule, config: Config): string | undefined {
  return rule.proxy ?? config.default.proxy;
}
