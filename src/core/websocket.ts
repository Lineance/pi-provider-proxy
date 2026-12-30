import { currentScope } from "./context.js";
import { resolveRoute } from "./resolve.js";
import type { ProxyStats } from "./stats.js";

type Construct = (target: typeof WebSocket, args: unknown[], newTarget: typeof WebSocket) => WebSocket;
interface Relay {
  owner?: object | undefined;
  construct?: Construct | undefined;
  bases: WeakMap<typeof WebSocket, typeof WebSocket>;
}
const RELAY_KEY = Symbol.for("pi-provider-proxy.nativeWebSocketRelay.v1");

/** Shared indirection also reaches Pi's constructor cached before /reload. */
function relay(): Relay {
  const globals = globalThis as unknown as Record<symbol, Relay | undefined>;
  return (globals[RELAY_KEY] ??= { bases: new WeakMap() });
}

/** Bun's native WebSocket supports `proxy`, unlike the WHATWG constructor. */
export class NativeWebSocketBridge {
  private original: typeof WebSocket | undefined;
  private wrapper: typeof WebSocket | undefined;
  private state = "not needed (undici/Node WebSocket uses dispatcher)";

  constructor(
    private readonly stats: ProxyStats,
    private readonly nativeBun = Boolean(process.versions["bun"]),
  ) {}

  describe(): string {
    return this.state;
  }

  private construct: Construct = (target, args, newTarget) => {
    const scope = currentScope();
    if (!scope?.policy.config.enabled) return Reflect.construct(target, args, newTarget) as WebSocket;
    const url = String(args[0]);
    const route = resolveRoute(new URL(url).hostname, scope.policy);
    if (route.kind === "inherit") return Reflect.construct(target, args, newTarget) as WebSocket;
    const input = args[1];
    const options =
      typeof input === "object" && input !== null && !Array.isArray(input)
        ? { ...input }
        : input === undefined
          ? {}
          : { protocols: input };
    const routed = { ...options, proxy: route.kind === "proxy" ? route.url : undefined };
    this.stats.record(new URL(url).hostname, route, "native-websocket");
    return Reflect.construct(target, [args[0], routed, ...args.slice(2)], newTarget) as WebSocket;
  };

  ensure(undiciWebSocket?: unknown): void {
    if (!this.nativeBun) return;
    const shared = relay();
    shared.owner = this;
    shared.construct = this.construct;
    if (globalThis.WebSocket === undiciWebSocket) {
      this.state = "undici dispatcher (cached native constructor relay active)";
      return;
    }
    if (this.wrapper && globalThis.WebSocket === this.wrapper) return;
    const original = globalThis.WebSocket;
    if (typeof original !== "function") {
      this.state = "unavailable";
      return;
    }
    let base = original;
    for (let previous = shared.bases.get(base); previous; previous = shared.bases.get(base)) base = previous;
    const wrapper = new Proxy(base, {
      construct(target, args: unknown[], newTarget) {
        return shared.construct
          ? shared.construct(target, args, newTarget as typeof WebSocket)
          : (Reflect.construct(target, args, newTarget) as WebSocket);
      },
    });
    try {
      globalThis.WebSocket = wrapper;
      if (globalThis.WebSocket !== wrapper) throw new Error("not writable");
      shared.bases.set(wrapper, base);
      this.original = original;
      this.wrapper = wrapper;
      this.state = "native Bun bridge installed (constructor-time routing; reload-safe relay)";
    } catch {
      if (shared.owner === this) {
        shared.owner = undefined;
        shared.construct = undefined;
      }
      this.state = "native Bun bridge unavailable; scoped env is best-effort only";
    }
  }

  uninstall(): void {
    const shared = relay();
    if (shared.owner === this) {
      shared.owner = undefined;
      shared.construct = undefined;
    }
    if (this.wrapper && this.original && globalThis.WebSocket === this.wrapper) {
      try {
        globalThis.WebSocket = this.original;
      } catch {
        this.state = "restoration refused by host; retained wrapper is inert";
      }
    }
    this.wrapper = undefined;
    this.original = undefined;
  }
}
