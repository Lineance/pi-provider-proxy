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
import { probeProvider, type ProbeResult } from "../core/probe.js";
import { buildProviderIndex, type ProviderIndex } from "../core/providers.js";
import { explainRoute, formatRoute, resolveRoute, type ResolveContext, type Route } from "../core/resolve.js";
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
}

const EMPTY_INDEX: ProviderIndex = {
  hostToProviders: new Map(),
  providerHosts: new Map(),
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

  constructor(options: ProxyRuntimeOptions) {
    this.api = options.api;
    this.env = options.env ?? process.env;
    this.loaded = loadConfig({ cwd: process.cwd(), env: this.env });
    this.installer = new DispatcherInstaller({
      resolveRoute: (host) => this.route(host),
      stats: this.stats,
      tuning: this.tuning,
      env: this.env,
      onReinstalled: () => {
        debug("dispatcher was replaced by someone else; reinstalled");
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
    this.loaded = loadConfig({
      cwd: ctx.cwd,
      env: this.env,
      projectTrusted: options.projectTrusted ?? safeIsProjectTrusted(ctx),
    });

    // provider → host comes from the model catalogue; top-level `hosts` rules are the escape hatch.
    this.index = buildProviderIndex(
      ctx.modelRegistry.getAll().map((model) => ({ provider: model.provider, baseUrl: model.baseUrl })),
    );

    const settings = safeSettings(this.api);
    const timeout = readTimeout(settings);
    this.tuning = {
      ...DEFAULT_AGENT_TUNING,
      ...(timeout === undefined ? {} : { headersTimeoutMs: timeout, bodyTimeoutMs: timeout }),
    };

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
    if (state.status === "installed") this.notifiedInstallFailure = undefined;
    return state;
  }

  async uninstall(): Promise<void> {
    await this.installer.uninstall();
  }

  route(host: string): Route {
    return resolveRoute(host, this.resolveContext());
  }

  resolveContext(): ResolveContext {
    return { config: this.loaded.config, hostToProviders: this.index.hostToProviders };
  }

  explain(host: string): string[] {
    return explainRoute(host, this.resolveContext());
  }

  routeLabel(host: string): string {
    return formatRoute(this.route(host));
  }

  providerHosts(provider: string): string[] {
    return this.index.providerHosts.get(provider) ?? [];
  }

  baseUrlFor(provider: string): string | undefined {
    const hosts = this.providerHosts(provider);
    const host = hosts[0];
    return host === undefined ? undefined : `https://${host}`;
  }

  /** Effective route for a provider (first host wins when it has several). */
  routeForProvider(provider: string): Route | undefined {
    const host = this.providerHosts(provider)[0];
    return host === undefined ? undefined : this.route(host);
  }

  async probe(provider: string, fetchImpl?: typeof fetch): Promise<ProbeResult> {
    const baseUrl = this.baseUrlFor(provider);
    if (baseUrl === undefined) {
      throw new Error(`unknown provider "${provider}" — no model uses it in this session`);
    }
    return probeProvider({
      provider,
      baseUrl,
      route: this.route(new URL(baseUrl).hostname),
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    });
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
    writeConfigFile(path, serializeRawConfig(raw));
    debug("config saved", path);
    this.loaded =
      target === "project"
        ? this.recomputeLoaded({ ...this.loaded.raw, project: raw })
        : this.recomputeLoaded({ ...this.loaded.raw, global: raw });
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

  setStatusLine(mode: Config["statusLine"], showDirect?: boolean, target: ConfigTarget = "global"): void {
    this.mutateLayer(target, (raw) => {
      raw.statusLine = mode;
      if (showDirect !== undefined) raw.statusLineShowDirect = showDirect;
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
