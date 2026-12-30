import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { urlToHttpOptions } from "node:url";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";

import { currentScope } from "./context.js";
import { resolveRoute, RoutingError } from "./resolve.js";
import type { ProxyStats } from "./stats.js";

type Request = (...args: unknown[]) => http.ClientRequest;
type Agent = http.Agent | https.Agent | HttpProxyAgent<string> | HttpsProxyAgent<string>;
interface Installed {
  module: typeof http | typeof https;
  request: typeof http.request;
  get: typeof http.get;
  wrapper: typeof http.request;
  getWrapper: typeof http.get;
}

/** Opt-in, reversible bridge. Only calls inside this extension's ALS scope change. */
export class NodeHttpBridge {
  private installed: Installed[] = [];
  private readonly agents = new Map<string, Agent>();
  private readonly notices = new Set<string>();
  private active = false;

  constructor(private readonly stats: ProxyStats) {}

  diagnostics(): string[] {
    return [...this.notices];
  }
  isInstalled(): boolean {
    return (
      this.active &&
      this.installed.length > 0 &&
      this.installed.every(
        (entry) => entry.module.request === entry.wrapper && entry.module.get === entry.getWrapper,
      )
    );
  }

  ensure(): void {
    if (
      this.installed.length > 0 &&
      this.installed.every(
        (entry) => entry.module.request === entry.wrapper && entry.module.get === entry.getWrapper,
      )
    )
      return;
    this.uninstall();
    this.active = true;
    for (const module of [http, https]) {
      const request = module.request;
      const get = module.get;
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- Share ownership across both installed function overloads.
      const owner = this;
      const wrapper = function (...args: unknown[]): http.ClientRequest {
        const scope = currentScope();
        if (!owner.active || !scope?.policy.config.enabled || !scope.policy.config.nodeHttp) {
          return Reflect.apply(request as Request, module, args);
        }
        const first = args[0];
        const isUrl = typeof first === "string" || first instanceof URL;
        let options: http.RequestOptions;
        if (isUrl) {
          options = {
            ...urlToHttpOptions(first instanceof URL ? first : new URL(first)),
            ...(typeof args[1] === "object" && args[1] !== null ? args[1] : {}),
          };
        } else options = { ...(first as http.RequestOptions | undefined) };
        if (options.socketPath) return Reflect.apply(request as Request, module, args);
        const hostname = (options.hostname ?? options.host ?? "localhost").replace(/^\[|\]$/g, "");
        const route = resolveRoute(hostname, scope.policy);
        if (route.kind === "inherit") return Reflect.apply(request as Request, module, args);
        const protocol = options.protocol ?? (module === https ? "https:" : "http:");
        // Preserve client TLS settings carried by the original SDK's agent. Never
        // copy proxy headers/auth from an agent onto a target request.
        const originalAgent = options.agent;
        if (originalAgent && typeof originalAgent === "object") {
          const name = originalAgent.constructor.name;
          if (!["Agent", "HttpProxyAgent", "HttpsProxyAgent"].includes(name)) {
            owner.notices.add("custom Node HTTP agent: routing is not guaranteed");
            if (scope.policy.config.failureMode === "strict")
              throw new RoutingError("unsupported custom Node HTTP agent");
            return Reflect.apply(request as Request, module, args);
          }
          const source = (originalAgent as unknown as { options?: Record<string, unknown> }).options;
          const target = options as unknown as Record<string, unknown>;
          for (const key of [
            "ca",
            "cert",
            "key",
            "pfx",
            "passphrase",
            "rejectUnauthorized",
            "servername",
            "checkServerIdentity",
            "ciphers",
            "minVersion",
            "maxVersion",
            "secureProtocol",
          ]) {
            if (target[key] === undefined && source?.[key] !== undefined) target[key] = source[key];
          }
        }
        const cacheKey = `${scope.generation}:${protocol}:${route.kind}:${route.kind === "proxy" ? route.url : ""}`;
        let agent = owner.agents.get(cacheKey);
        if (!agent) {
          agent =
            route.kind === "direct"
              ? protocol === "https:"
                ? new https.Agent({ keepAlive: true })
                : new http.Agent({ keepAlive: true })
              : protocol === "https:"
                ? new HttpsProxyAgent(route.url)
                : new HttpProxyAgent(route.url);
          owner.agents.set(cacheKey, agent);
        }
        options.agent = agent;
        owner.stats.record(hostname, route, "node-http");
        const callback = args.findLast((entry) => typeof entry === "function");
        return Reflect.apply(request as Request, module, callback ? [options, callback] : [options]);
      } as typeof http.request;
      const getWrapper = function (...args: unknown[]): http.ClientRequest {
        const scope = currentScope();
        if (!owner.active || !scope?.policy.config.enabled || !scope.policy.config.nodeHttp) {
          return Reflect.apply(get as Request, module, args);
        }
        const result = Reflect.apply(wrapper as Request, module, args);
        result.end();
        return result;
      } as typeof http.get;
      module.request = wrapper;
      module.get = getWrapper;
      this.installed.push({ module, request, get, wrapper, getWrapper });
    }
    syncBuiltinESMExports();
  }

  retire(): void {
    for (const agent of this.agents.values()) agent.destroy();
    this.agents.clear();
  }

  uninstall(): void {
    if (!this.active && this.installed.length === 0 && this.agents.size === 0) return;
    this.active = false;
    for (const entry of this.installed) {
      if (entry.module.request === entry.wrapper) entry.module.request = entry.request;
      if (entry.module.get === entry.getWrapper) entry.module.get = entry.get;
    }
    this.installed = [];
    this.retire();
    syncBuiltinESMExports();
  }
}
