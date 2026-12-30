/**
 * Minimal structural types for the parts of `undici` this extension touches.
 *
 * The extension never imports `undici` statically: it resolves a copy at
 * runtime (pi's own instance when it is loadable, otherwise the packaged
 * dependency) and types against this structural subset. Instances from
 * different copies interoperate because undici keeps the process-wide
 * dispatcher in a `Symbol.for()` slot on `globalThis`.
 */

/** Options handed to a dispatcher by `fetch`. Only `origin` is inspected. */
export type DispatcherRequestOptions = Record<string, unknown> & { origin?: string | URL };

/** Undici handler objects are opaque to this extension. */
export type DispatcherHandler = Record<string, unknown>;

/** The subset of `undici.Dispatcher` used here. */
export interface Dispatcher {
  dispatch(options: DispatcherRequestOptions, handler: DispatcherHandler): boolean;
  close(): Promise<void>;
  destroy(error?: Error | null): Promise<void>;
}

/** Constructor shape for undici's agent classes. */
export type DispatcherConstructor = new (options?: Record<string, unknown>) => Dispatcher;

/** Constructor shape for `ProxyAgent`. */
export type ProxyAgentConstructor = new (options: { uri: string } & Record<string, unknown>) => Dispatcher;

/** The subset of the `undici` module namespace this extension needs. */
export interface UndiciModule {
  Dispatcher: DispatcherConstructor;
  Agent: DispatcherConstructor;
  ProxyAgent: ProxyAgentConstructor;
  getGlobalDispatcher(): Dispatcher | undefined;
  setGlobalDispatcher(dispatcher: Dispatcher): void;
  WebSocket?: unknown;
  fetch?: typeof globalThis.fetch;
  Request?: typeof Request;
}

/** Result of resolving pi's own undici instance. */
export interface UndiciResolution {
  module: UndiciModule;
  /** File URL the module was loaded from. */
  path: string;
  /**
   * True when a process-wide dispatcher was already installed. This alone does
   * not prove that the host's native fetch uses undici; the scoped bridge covers it.
   */
  affectsPi: boolean;
}

/** Thrown when no usable undici instance can be located. */
export class UndiciResolutionError extends Error {
  override readonly name = "UndiciResolutionError";

  constructor(
    message: string,
    readonly attempts: readonly string[] = [],
  ) {
    super(message);
  }
}
