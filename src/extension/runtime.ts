/**
 * Runtime state for the extension: effective config, provider index, stats and
 * the dispatcher installer. Everything the command handler and the lifecycle
 * hooks need lives here, so `index.ts` stays a thin wiring file.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  buildConfig,
  canonicalJson,
  parseConfigLayer,
  serializeRawConfig,
  type Config,
  type ConfigIssue,
  type ConfigLayer,
  type ProjectAccess,
  type RawConfig,
  type RouteRule,
} from "../core/config.js";
import { DispatcherInstaller, type InstallState } from "../core/install.js";
import { debug } from "../core/log.js";
import { currentScope, withScope, type Operation, type RequestScope } from "../core/context.js";
import { ProviderHooks } from "../core/provider-hooks.js";
import { NodeHttpBridge } from "../core/node-http.js";
import { NativeWebSocketBridge } from "../core/websocket.js";
import { ScopedFetchBridge } from "../core/fetch.js";
import { prepareSdkOptions } from "../core/sdk.js";
import { probeProvider, probeWebSocket, type ProbeResult } from "../core/probe.js";
import { buildProviderIndex, type ProviderIndex, type ProviderModelLike } from "../core/providers.js";
import {
  explainRoute,
  formatRoute,
  resolveRoute,
  RoutingError,
  type ResolveContext,
  type Route,
} from "../core/resolve.js";
import { DEFAULT_AGENT_TUNING, type AgentTuning } from "../core/router.js";
import { ProxyStats } from "../core/stats.js";
import {
  loadConfig,
  readConfigFile,
  writeConfigFile,
  canonicalProjectPath,
  type LoadedConfig,
} from "../core/store.js";

export type ConfigTarget = "global" | "project";

export interface ProxyRuntimeOptions {
  api: ExtensionAPI;
  env?: Record<string, string | undefined> | undefined;
  providerIds?: readonly string[];
  cleanupSession?: ((sessionId: string) => void) | undefined;
}

const EMPTY_INDEX: ProviderIndex = {
  hostToProviders: new Map(),
  providerHosts: new Map(),
  providerUrls: new Map(),
  providerApis: new Map(),
  providerTypes: new Map(),
  conflicts: new Map(),
};

export class ProxyRuntime {
  readonly stats = new ProxyStats();

  private loaded: LoadedConfig;
  private index: ProviderIndex = EMPTY_INDEX;
  private tuning: AgentTuning = DEFAULT_AGENT_TUNING;
  private readonly installer: DispatcherInstaller;
  private notifiedInstallFailure: string | undefined;
  private readonly api: ExtensionAPI;
  private readonly env: Record<string, string | undefined>;
  private readonly hooks: ProviderHooks;
  private readonly nodeHttp = new NodeHttpBridge(this.stats);
  private readonly webSocket = new NativeWebSocketBridge(this.stats);
  private readonly fetchBridge: ScopedFetchBridge;
  private readonly options: ProxyRuntimeOptions;
  private generation = 0;
  private probes = 0;
  private readonly notices = new Set<string>();

  constructor(options: ProxyRuntimeOptions) {
    this.api = options.api;
    this.options = options;
    this.env = options.env ?? process.env;
    this.loaded = loadConfig({ cwd: process.cwd(), env: this.env });
    this.installer = new DispatcherInstaller({
      resolveRoute: (host) => this.route(host),
      stats: this.stats,
      tuning: this.tuning,
      strict: () => (currentScope()?.policy.config ?? this.config).failureMode === "strict",
      env: this.env,
      onReinstalled: () => {
        debug("dispatcher was replaced by someone else; reinstalled");
      },
    });
    this.fetchBridge = new ScopedFetchBridge(() => this.installer.getFetchTransport(), this.stats);
    this.hooks = new ProviderHooks({
      enabled: () => this.config.enabled && this.installState().status !== "disabled",
      scope: (provider, operation) => this.requestScope(provider, operation),
      prepare: (model, input, scope) => {
        const request = input as { fetch?: unknown } | undefined;
        if (request?.fetch !== undefined && !this.fetchBridge.managed(request.fetch)) {
          this.notices.add("custom fetch: dispatcher coverage depends on the supplied implementation");
          if (scope.policy.config.failureMode === "strict")
            throw new RoutingError("strict routing cannot guarantee a custom fetch implementation");
        }
        const metadata = model as { api?: string } | undefined;
        return this.fetchBridge.prepare(metadata?.api, prepareSdkOptions(model, input, scope));
      },
    });
  }

  /** Effective config (defaults applied, project layer merged). */
  get config(): Config {
    return this.loaded.config;
  }

  get issues(): ConfigIssue[] {
    return this.loaded.issues;
  }

  get configPaths(): { global: string; project: string; projectLoaded: boolean } {
    return {
      global: this.loaded.globalPath,
      project: this.loaded.projectPath,
      projectLoaded: this.loaded.projectLoaded,
    };
  }

  /** The global config's projectAccess decision for the current directory. */
  get projectDecision(): ProjectAccess | undefined {
    return this.loaded.projectDecision;
  }

  /** True when a `.pi/pi-provider-proxy.json` exists in the project (read or not). */
  get projectFileExists(): boolean {
    return this.loaded.projectFileExists;
  }

  /** True when the project layer may be read and written. */
  get projectAllowed(): boolean {
    return this.loaded.projectAllowed;
  }

  /** One-line user guidance about the project layer, or undefined when all is well. */
  projectNotice(): string | undefined {
    if (this.loaded.projectDecision === undefined && this.loaded.projectFileExists) {
      return (
        'pi-provider-proxy: found a project proxy config — it is ignored until you run "/proxy project allow". ' +
        `(${this.loaded.projectPath})`
      );
    }
    if (this.loaded.projectDecision === "allow" && !this.loaded.projectAllowed) {
      return "pi-provider-proxy: project config is allowlisted but pi considers this project untrusted — trust the project to enable its proxy layer";
    }
    return undefined;
  }

  get knownProviders(): Map<string, string[]> {
    return this.index.providerHosts;
  }

  get hostConflicts(): Map<string, string[]> {
    return this.index.conflicts;
  }

  installState(): InstallState {
    return this.installer.getState();
  }

  /** Installer state with the tried undici locations, for `/proxy`. */
  installStateText(): string {
    return this.installer.describeState();
  }

  /** Reload config + provider index from disk/registry, then ensure install. */
  async refresh(ctx: ExtensionContext, options: { projectTrusted?: boolean } = {}): Promise<void> {
    const loaded = loadConfig({
      cwd: ctx.cwd,
      env: this.env,
      projectTrusted: options.projectTrusted ?? safeIsProjectTrusted(ctx),
    });
    this.applyRoutingChange(loaded.config);
    this.loaded = loaded;
    this.syncProviders(ctx);

    const settings = safeSettings(this.api);
    const timeout = readTimeout(settings);
    this.tuning = {
      ...DEFAULT_AGENT_TUNING,
      ...(timeout === undefined ? {} : { headersTimeoutMs: timeout, bodyTimeoutMs: timeout }),
    };

    this.installer.setTuning(this.tuning);
    await this.ensureInstalled(ctx);
    debug("runtime refreshed", {
      providers: this.index.providerHosts.size,
      layers: this.loaded.layers,
      issues: this.loaded.issues.length,
    });
  }

  /** Cheap identity check; installs on first use and after dispatcher resets. */
  async ensureInstalled(ctx?: ExtensionContext): Promise<InstallState> {
    const state = await this.installer.ensure();
    if (state.status === "failed" && this.notifiedInstallFailure !== state.reason) {
      this.notifiedInstallFailure = state.reason;
      ctx?.ui.notify(
        `pi-provider-proxy: proxy routing unavailable — ${this.installer.describeState()}`,
        "warning",
      );
    }
    if (state.status === "installed") {
      this.notifiedInstallFailure = undefined;
      this.fetchBridge.ensure();
      this.webSocket.ensure(this.installer.getWebSocket());
      if (this.config.enabled && this.config.nodeHttp) {
        if (!this.hooks.busy) this.nodeHttp.ensure();
        else if (!this.nodeHttp.isInstalled())
          this.notices.add(
            "Node HTTP exports changed during active calls; adapter repair deferred until idle reconciliation",
          );
      } else this.nodeHttp.uninstall();
    }
    return state;
  }

  async uninstall(): Promise<void> {
    this.hooks.uninstall();
    this.webSocket.uninstall();
    this.fetchBridge.uninstall();
    this.nodeHttp.uninstall();
    await this.installer.uninstall();
  }

  /** Reconcile effective objects without re-registering/replacing any Provider. */
  syncProviders(ctx: ExtensionContext): void {
    const registry = ctx.modelRegistry;
    const models: ProviderModelLike[] = [...registry.getAll()];
    if (typeof registry.getModelsOfType === "function")
      for (const type of ["image", "classifier"] as const) {
        models.push(...registry.getModelsOfType(type));
      }
    const ids = new Set([
      ...models.map((model) => model.provider).filter((id): id is string => id !== undefined),
      ...Object.keys(this.config.providers),
      ...Object.keys(this.config.operations),
      ...(this.options.providerIds ?? []),
      ...(typeof registry.getRegisteredProviderIds === "function" ? registry.getRegisteredProviderIds() : []),
    ]);
    const providers: { id: string; value: unknown }[] = [];
    for (const id of ids) {
      const provider = registry.getProvider(id);
      if (!provider) continue;
      providers.push({ id, value: provider });
      if (provider.baseUrl) models.push({ provider: id, baseUrl: provider.baseUrl, type: "provider" });
      try {
        models.push(...(provider.getAllModels?.() ?? provider.getModels()));
      } catch {
        this.notices.add("a provider's model catalogue could not be read");
      }
    }
    this.index = buildProviderIndex(models);
    this.hooks.reconcile(providers);
  }

  requestScope(provider: string, operation: Operation): RequestScope {
    if (this.config.failureMode === "strict" && this.installState().status !== "installed") {
      throw new RoutingError("strict routing requires an installed dispatcher");
    }
    if (
      this.config.failureMode === "strict" &&
      this.issues.some((issue) => /^(default|providers|hosts|operations|nodeHttp)(\.|$)/.test(issue.path))
    ) {
      throw new RoutingError(
        "invalid routing configuration; inspect /proxy and fix it before strict requests",
      );
    }
    if (
      this.config.failureMode === "strict" &&
      (operation === "auth" || operation === "discovery") &&
      !this.fetchBridge.canRouteGlobals()
    ) {
      throw new RoutingError(
        "strict auth/discovery requires undici host fetch or an installed scoped fetch bridge",
      );
    }
    return {
      provider,
      operation,
      generation: this.generation,
      observations: new Set(),
      policy: { ...this.resolveContext(), provider, operation },
    };
  }

  route(host: string): Route {
    return resolveRoute(host, currentScope()?.policy ?? this.resolveContext());
  }

  capabilities(provider?: string): string[] {
    const reports = this.hooks
      .coverage()
      .filter((report) => provider === undefined || report.provider === provider);
    return [
      `failure policy: ${this.config.failureMode}; routing generation: ${this.generation}`,
      `undici HTTP/SSE/JSON + undici WebSocket: ${this.installState().status}`,
      `WebSocket: ${this.webSocket.describe()}`,
      `scoped fetch bridge: ${this.fetchBridge.describe()}`,
      `scoped Node HTTP(S) bridge: ${this.nodeHttp.isInstalled() ? "installed" : "off (Google ADC/SDK credential traffic may bypass dispatcher)"}`,
      "SDK env: Bedrock/Codex request-level adapter (not proof of a successful network call)",
      ...(provider !== undefined && reports.length === 0
        ? [`${provider}: no effective Provider object was intercepted`]
        : []),
      ...reports.map(
        (report) =>
          `${report.provider}: intercepted ${report.methods.join(", ") || "none"}${report.issues.length ? `; PARTIAL: ${report.issues.join("; ")}` : ""}`,
      ),
      ...this.notices,
      ...this.fetchBridge.diagnostics(),
      ...this.nodeHttp.diagnostics(),
      "limits: before session_start, objects replaced since the last reconciliation, captured constructors/clients, external processes and browser traffic are not guaranteed",
      "Bun native bridge requires runtime verification; install status is not an end-to-end test",
      "strict is not an OS network sandbox; it blocks failures only on intercepted paths",
    ];
  }

  private applyRoutingChange(next: Config): void {
    if (routingSignature(this.config) === routingSignature(next)) return;
    if (this.hooks.busy || this.probes > 0)
      throw new RoutingError("provider calls are active; retry proxy changes after they finish");
    if (this.hooks.sessionIds.length > 0 && !this.options.cleanupSession) {
      throw new RoutingError(
        "cannot retire cached provider connections in this host; restart Pi to apply routing changes",
      );
    }
    for (const session of this.hooks.sessionIds) this.options.cleanupSession?.(session);
    this.nodeHttp.retire();
    this.generation += 1;
  }

  resolveContext(): ResolveContext {
    return { config: this.loaded.config, hostToProviders: this.index.hostToProviders };
  }

  explain(host: string, provider?: string, operation?: Operation): string[] {
    try {
      return explainRoute(host, { ...this.resolveContext(), provider, operation });
    } catch (error) {
      return [
        `host: ${host}`,
        `route: BLOCKED (${error instanceof RoutingError ? error.message : "routing failed"})`,
      ];
    }
  }

  routeLabel(host: string): string {
    try {
      return formatRoute(this.route(host));
    } catch {
      return "BLOCKED";
    }
  }

  providerHosts(provider: string): string[] {
    return this.index.providerHosts.get(provider) ?? [];
  }

  baseUrlFor(provider: string): string | undefined {
    return this.index.providerUrls.get(provider)?.[0];
  }

  /** Effective route for a provider (first host wins when it has several). */
  routeForProvider(provider: string): Route | undefined {
    const host = this.providerHosts(provider)[0];
    if (host === undefined) return undefined;
    try {
      return resolveRoute(host, { ...this.resolveContext(), provider, operation: "chat" });
    } catch {
      return undefined;
    }
  }

  async probe(provider: string, fetchImpl?: typeof fetch): Promise<ProbeResult> {
    const baseUrl = this.baseUrlFor(provider);
    if (baseUrl === undefined) {
      throw new Error(`unknown provider "${provider}" — no model uses it in this session`);
    }
    const scope = this.requestScope(provider, "probe");
    this.probes += 1;
    try {
      const result = await withScope(scope, () =>
        probeProvider({
          provider,
          baseUrl,
          route: this.route(new URL(baseUrl).hostname),
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        }),
      );
      return { ...result, observedAdapters: [...(scope.observations ?? [])] };
    } finally {
      this.probes -= 1;
    }
  }

  async probeWebSocket(provider: string, url: string): Promise<ProbeResult> {
    if (!this.knownProviders.has(provider)) throw new Error("unknown provider");
    const scope = this.requestScope(provider, "probe");
    this.probes += 1;
    try {
      const result = await withScope(scope, () =>
        probeWebSocket({ provider, baseUrl: url, route: this.route(new URL(url).hostname) }),
      );
      return { ...result, observedAdapters: [...(scope.observations ?? [])] };
    } finally {
      this.probes -= 1;
    }
  }

  /**
   * Rewrite exactly one layer: apply the mutation to that layer's own values,
   * write the file, then rebuild the merged config from the stored layers.
   * Writes never leak values across layers (the merged config is derived, not
   * persisted).
   */
  private mutateLayer(target: ConfigTarget, mutate: (raw: RawConfig) => void): void {
    if (target === "project" && !this.loaded.projectAllowed) {
      throw new Error(
        this.loaded.projectDecision === "allow"
          ? "the project is allowlisted but pi considers it untrusted — trust the project before writing its proxy layer"
          : "the project proxy layer is not enabled — run /proxy project allow first (writes without --project go to the global config)",
      );
    }
    this.assertLayerUnchanged(target);
    const path = target === "project" ? this.loaded.projectPath : this.loaded.globalPath;
    const base = target === "project" ? this.loaded.raw.project : this.loaded.raw.global;
    const raw: RawConfig = { ...(base ?? {}) };
    mutate(raw);
    const loaded =
      target === "project"
        ? this.recomputeLoaded({ ...this.loaded.raw, project: raw })
        : this.recomputeLoaded({ ...this.loaded.raw, global: raw });
    this.applyRoutingChange(loaded.config);
    writeConfigFile(path, serializeRawConfig(raw));
    debug("config saved", path);
    this.loaded = loaded;
  }

  /**
   * Refuse the write when the layer on disk no longer matches what we loaded,
   * so an external edit (or another pi session) is never silently lost. The
   * comparison is key-order-insensitive; the fix is always the same: run
   * `/proxy reload` and repeat the command.
   */
  private assertLayerUnchanged(target: ConfigTarget): void {
    const path = target === "project" ? this.loaded.projectPath : this.loaded.globalPath;
    const snapshot = target === "project" ? this.loaded.raw.project : this.loaded.raw.global;
    const file = readConfigFile(path);
    if (file.error !== undefined) {
      throw new Error(`cannot update ${path}: ${file.error} — fix the file or run /proxy reload`);
    }
    if (file.raw === undefined) {
      if (snapshot !== undefined && Object.keys(snapshot).length > 0) {
        throw new Error(`${path} was deleted since it was loaded — run /proxy reload before writing`);
      }
      return;
    }
    const disk = parseConfigLayer(file.raw, path, { allowProjectAccess: target === "global" });
    if (canonicalJson(disk.value) !== canonicalJson(snapshot ?? {})) {
      throw new Error(`${path} changed on disk since it was loaded — run /proxy reload, then retry`);
    }
  }

  /** Rebuild the merged config from per-layer raw values (in-memory only). */
  private recomputeLoaded(raw: { global: RawConfig; project: RawConfig | undefined }): LoadedConfig {
    const layers: ConfigLayer[] = [];
    if (Object.keys(raw.global).length > 0) {
      layers.push({ label: this.loaded.globalPath, raw: raw.global, allowProjectAccess: true });
    }
    if (raw.project !== undefined && Object.keys(raw.project).length > 0) {
      layers.push({ label: this.loaded.projectPath, raw: raw.project });
    }
    const built = buildConfig(layers);
    return {
      ...this.loaded,
      config: built.config,
      issues: [...this.loaded.readIssues, ...built.issues],
      layers: built.layers,
      projectLoaded: built.layers.includes(this.loaded.projectPath),
      raw,
    };
  }

  setFailureMode(mode: Config["failureMode"], target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.failureMode = mode;
    });
  }

  setNodeHttp(enabled: boolean, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.nodeHttp = enabled;
    });
  }

  setOperationRule(
    provider: string,
    operation: Operation,
    rule: RouteRule | undefined,
    target: ConfigTarget = "global",
  ): void {
    this.mutateLayer(target, (raw) => {
      const rules = { ...raw.operations?.[provider] };
      if (rule === undefined) Reflect.deleteProperty(rules, operation);
      else rules[operation] = rule;
      raw.operations = { ...raw.operations, [provider]: rules };
    });
  }

  setStatusLine(mode: Config["statusLine"], showDirect?: boolean, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.statusLine = mode;
      if (showDirect !== undefined) raw.statusLineShowDirect = showDirect;
    });
  }

  setStatusLineColor(color: Config["statusLineColor"], target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.statusLineColor = color;
    });
  }

  setEnabled(enabled: boolean, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.enabled = enabled;
    });
  }

  setDefaultRule(rule: RouteRule, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.default = rule;
    });
  }

  setProviderRule(provider: string, rule: RouteRule | undefined, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.providers =
        rule === undefined ? withoutKey(raw.providers, provider) : { ...raw.providers, [provider]: rule };
    });
  }

  setHostRule(host: string, rule: RouteRule | undefined, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.hosts = rule === undefined ? withoutKey(raw.hosts, host) : { ...raw.hosts, [host]: rule };
    });
  }

  /**
   * Record whether a project directory may load its own layer. Always written
   * to the GLOBAL config: a project must never be able to allowlist itself.
   */
  setProjectAccess(cwd: string, decision: ProjectAccess | undefined): void {
    this.mutateLayer("global", (raw) => {
      const key = canonicalProjectPath(cwd);
      raw.projectAccess =
        decision === undefined
          ? withoutKey(raw.projectAccess, key)
          : { ...raw.projectAccess, [key]: decision };
    });
  }
}

function routingSignature(config: Config): string {
  return canonicalJson({
    enabled: config.enabled,
    default: config.default,
    providers: config.providers,
    hosts: config.hosts,
    operations: config.operations,
    loopbackAlwaysDirect: config.loopbackAlwaysDirect,
    failureMode: config.failureMode,
    nodeHttp: config.nodeHttp,
  });
}

function readTimeout(settings: Record<string, unknown>): number | undefined {
  const raw = settings["httpIdleTimeoutMs"];
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string") {
    if (raw.trim().toLowerCase() === "disabled") return 0;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function safeSettings(api: ExtensionAPI): Record<string, unknown> {
  try {
    return api.getSettings() as unknown as Record<string, unknown>;
  } catch {
    return {};
  }
}

function safeIsProjectTrusted(ctx: ExtensionContext): boolean {
  try {
    return ctx.isProjectTrusted();
  } catch {
    return false;
  }
}

function withoutKey<T>(record: Record<string, T> | undefined, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record ?? {}).filter(([entryKey]) => entryKey !== key));
}
