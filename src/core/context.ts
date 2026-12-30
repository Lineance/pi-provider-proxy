import { AsyncLocalStorage } from "node:async_hooks";

import type { ResolveContext } from "./resolve.js";

export const OPERATIONS = ["chat", "image", "classifier", "deferred", "auth", "discovery", "probe"] as const;
export type Operation = (typeof OPERATIONS)[number];

/** Request-local metadata only. Never contains credentials, headers or payloads. */
export interface RequestScope {
  provider: string;
  operation: Operation;
  generation: number;
  policy: ResolveContext;
  observations?: Set<string>;
}

const storage = new AsyncLocalStorage<RequestScope>();

export function currentScope(): RequestScope | undefined {
  return storage.getStore();
}

export function withScope<T>(scope: RequestScope, callback: () => T): T {
  return storage.run(scope, callback);
}

export function withoutScope<T>(callback: () => T): T {
  return storage.exit(callback);
}
