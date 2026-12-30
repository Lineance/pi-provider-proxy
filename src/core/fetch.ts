import type { Dispatcher } from "../types.js";
import { currentScope } from "./context.js";
import { resolveRoute, RoutingError } from "./resolve.js";
import type { ProxyStats } from "./stats.js";

export interface FetchTransport {
  fetch: typeof globalThis.fetch;
  dispatcher: Dispatcher;
  Request?: typeof Request | undefined;
}
type Invoke = (original: typeof fetch, receiver: unknown, args: unknown[]) => Promise<Response>;
interface Relay {
  owner?: object | undefined;
  invoke?: Invoke | undefined;
  bases: WeakMap<typeof fetch, typeof fetch>;
}
const KEY = Symbol.for("pi-provider-proxy.scopedFetchRelay.v1");
function relay(): Relay {
  const globals = globalThis as unknown as Record<symbol, Relay | undefined>;
  return (globals[KEY] ??= { bases: new WeakMap() });
}

/** Native Bun fetch ignores undici dispatchers. Only scoped network calls change. */
export class ScopedFetchBridge {
  private original: typeof fetch | undefined;
  private wrapper: typeof fetch | undefined;
  private installed = false;
  private state = "not installed";
  private readonly notices = new Set<string>();

  constructor(
    private readonly transport: () => FetchTransport | undefined,
    private readonly stats: ProxyStats,
  ) {}

  describe(): string {
    return this.state;
  }
  diagnostics(): string[] {
    return [...this.notices];
  }
  isInstalled(): boolean {
    return this.installed && globalThis.fetch === this.wrapper;
  }
  canRouteGlobals(): boolean {
    const transport = this.transport();
    return Boolean(transport && (globalThis.fetch === transport.fetch || this.isInstalled()));
  }

  managed(value: unknown): boolean {
    return (
      value === globalThis.fetch ||
      value === this.original ||
      value === this.wrapper ||
      value === this.transport()?.fetch ||
      (typeof value === "function" && relay().bases.has(value as typeof fetch))
    );
  }

  /** Counter SDKs which captured native fetch before extension initialization. */
  prepare(api: unknown, input: unknown): unknown {
    if (!this.wrapper || api === "bedrock-converse-stream") return input;
    const options = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
    if (options["fetch"] !== undefined && !this.managed(options["fetch"])) return input;
    return { ...options, fetch: this.wrapper };
  }

  ensure(): void {
    const transport = this.transport();
    if (!transport) {
      this.state = "unavailable (resolved module has no fetch)";
      return;
    }
    const shared = relay();
    shared.owner = this;
    shared.invoke = this.invoke;
    if (globalThis.fetch === transport.fetch) {
      this.state = "not needed (host fetch is resolved undici)";
      return;
    }
    if (this.isInstalled()) return;
    const original = globalThis.fetch;
    if (typeof original !== "function") {
      this.state = "unavailable (host has no fetch)";
      return;
    }
    let base = original;
    for (let previous = shared.bases.get(base); previous; previous = shared.bases.get(base)) base = previous;
    const wrapper = new Proxy(base, {
      apply(target, receiver, args: unknown[]) {
        return shared.invoke
          ? shared.invoke(target, receiver, args)
          : (Reflect.apply(target, receiver, args) as Promise<Response>);
      },
    });
    this.original = original;
    this.wrapper = wrapper;
    shared.bases.set(wrapper, base);
    try {
      globalThis.fetch = wrapper;
      if (globalThis.fetch !== wrapper) throw new Error("not writable");
      this.installed = true;
      this.state = "installed (Provider scopes only; unscoped/inherit behavior preserved)";
    } catch {
      this.installed = false;
      this.state = "PARTIAL: host fetch not writable; request-option injection only";
    }
  }

  private invoke: Invoke = async (original, receiver, args) => {
    const scope = currentScope();
    const pass = (): Promise<Response> => Reflect.apply(original, receiver, args) as Promise<Response>;
    if (!scope?.policy.config.enabled) return pass();
    const input = args[0];
    const init = typeof args[1] === "object" && args[1] !== null ? (args[1] as Record<string, unknown>) : {};
    const requestUrl =
      typeof input === "object" && input !== null && "url" in input ? String(input.url) : String(input);
    let url: URL;
    try {
      url = new URL(requestUrl);
    } catch {
      return pass();
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return pass();
    const route = resolveRoute(url.hostname, scope.policy);
    if (route.kind === "inherit") {
      this.stats.record(url.hostname, route, "native-fetch-inherit");
      return pass();
    }
    const transport = this.transport();
    if (!transport) throw new RoutingError("scoped fetch transport is unavailable; request blocked");
    // Native-only TLS/proxy knobs cannot silently disappear during translation.
    if (
      init["tls"] !== undefined ||
      init["proxy"] !== undefined ||
      (init["dispatcher"] !== undefined && init["dispatcher"] !== transport.dispatcher)
    ) {
      this.notices.add("custom fetch TLS/proxy/dispatcher options: partial coverage");
      if (scope.policy.config.failureMode === "strict")
        throw new RoutingError("unsupported custom fetch TLS/proxy/dispatcher options");
      return pass();
    }
    let translatedInput: unknown = input;
    let translated: Record<string, unknown> = { ...init, dispatcher: transport.dispatcher };
    const body = init["body"];
    if (
      typeof body === "object" &&
      body !== null &&
      ("getReader" in body || Symbol.asyncIterator in body) &&
      translated["duplex"] === undefined
    ) {
      translated["duplex"] = "half";
    }
    // Native Request/FormData/Blob brands can differ from undici's. Let the host
    // Request serialize its own BodyInit, then transfer the stream once, without
    // buffering or inspecting any payload. Already-undici Requests stay intact.
    if (!(transport.Request && input instanceof transport.Request)) {
      const request = new globalThis.Request(input as string | Request | URL, {
        ...init,
        ...(translated["duplex"] ? { duplex: "half" as const } : {}),
      });
      translatedInput = request.url;
      translated = {
        ...translated,
        method: request.method,
        headers: [...request.headers.entries()],
        signal: request.signal,
        redirect: request.redirect,
        cache: request.cache,
        credentials: request.credentials,
        integrity: request.integrity,
        keepalive: request.keepalive,
        mode: request.mode,
        referrer: request.referrer,
        referrerPolicy: request.referrerPolicy,
      };
      // Bun may clone a native Request body without disturbing the source. Read
      // the source stream in that case so fetch's bodyUsed semantics are kept.
      const source = input instanceof globalThis.Request ? input : undefined;
      const transferred = source && init["body"] == null && !source.bodyUsed ? source.body : request.body;
      if (transferred !== null) {
        translated["body"] = transferred;
        translated["duplex"] = "half";
      } else Reflect.deleteProperty(translated, "body");
    }
    scope.observations?.add("scoped-fetch");
    return Reflect.apply(transport.fetch, undefined, [translatedInput, translated]) as Promise<Response>;
  };

  uninstall(): void {
    const shared = relay();
    if (shared.owner === this) {
      shared.owner = undefined;
      shared.invoke = undefined;
    }
    if (this.wrapper && this.original && globalThis.fetch === this.wrapper) {
      try {
        globalThis.fetch = this.original;
      } catch {
        this.state = "restoration refused by host; retained wrapper is inert";
      }
    }
    this.installed = false;
    this.wrapper = undefined;
    this.original = undefined;
  }
}
