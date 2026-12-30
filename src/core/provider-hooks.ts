import { currentScope, withScope, withoutScope, type Operation, type RequestScope } from "./context.js";

type Method = (this: unknown, ...args: unknown[]) => unknown;
type ObjectLike = Record<PropertyKey, unknown>;

export interface ProviderCoverage {
  provider: string;
  methods: string[];
  issues: string[];
}

export interface ProviderHooksOptions {
  enabled(): boolean;
  scope(provider: string, operation: Operation): RequestScope;
  prepare(model: unknown, options: unknown, scope: RequestScope): unknown;
}

interface Patch {
  target: ObjectLike;
  key: string;
  original: Method;
  wrapper: Method;
  descriptor: PropertyDescriptor | undefined;
  owners: Set<string>;
}

function object(value: unknown): ObjectLike | undefined {
  return typeof value === "object" && value !== null ? (value as ObjectLike) : undefined;
}

/**
 * Decorates the effective objects IN PLACE. No registerProvider(), catalog copies,
 * auth-store access, or core/private registry mutations. Descriptor/identity based
 * cleanup never overwrites a later extension's replacement.
 */
export class ProviderHooks {
  private readonly patches = new Map<ObjectLike, Map<string, Patch>>();
  private readonly reports = new Map<string, ProviderCoverage>();
  private readonly active = new Set<object>();
  private readonly sessions = new Set<string>();
  private installed = true;

  constructor(private readonly options: ProviderHooksOptions) {}

  get busy(): boolean {
    return this.active.size > 0;
  }
  get sessionIds(): readonly string[] {
    return [...this.sessions];
  }
  coverage(): ProviderCoverage[] {
    return [...this.reports.values()];
  }

  reconcile(providers: readonly { id: string; value: unknown }[]): void {
    this.installed = true;
    this.reports.clear();
    for (const entries of this.patches.values()) for (const patch of entries.values()) patch.owners.clear();
    const retained = new Set<ObjectLike>();
    for (const { id, value } of providers) {
      const target = object(value);
      const report: ProviderCoverage = { provider: id, methods: [], issues: [] };
      this.reports.set(id, report);
      if (!target) {
        report.issues.push("Provider object unavailable");
        continue;
      }
      retained.add(target);
      for (const [key, operation] of [
        ["stream", "chat"],
        ["streamSimple", "chat"],
        ["generateImages", "image"],
        ["classify", "classifier"],
        ["fetchDeferred", "deferred"],
        ["cancelDeferred", "deferred"],
        ["refreshModels", "discovery"],
      ] as const)
        this.patch(target, key, id, operation, key !== "refreshModels", report);
      const auth = object(target["auth"]);
      for (const kind of ["apiKey", "oauth"] as const) {
        const methodOwner = object(auth?.[kind]);
        if (!methodOwner) continue;
        retained.add(methodOwner);
        for (const key of kind === "oauth" ? ["login", "refresh", "toAuth"] : ["login", "check", "resolve"]) {
          this.patch(methodOwner, key, id, "auth", false, report, `${kind}.`);
        }
      }
    }
    // Do not remove methods from an object that may still serve an in-flight call.
    if (!this.busy)
      for (const [target, patches] of this.patches) {
        if (retained.has(target)) continue;
        for (const patch of patches.values()) this.restore(patch);
        this.patches.delete(target);
      }
  }

  private patch(
    target: ObjectLike,
    key: string,
    provider: string,
    operation: Operation,
    hasOptions: boolean,
    report: ProviderCoverage,
    prefix = "",
  ): void {
    const current = target[key];
    if (typeof current !== "function") return;
    const existing = this.patches.get(target)?.get(key);
    if (existing?.wrapper === current) {
      existing.owners.add(provider);
      report.methods.push(prefix + key);
      if (existing.owners.size > 1)
        report.issues.push(`${prefix}${key}: shared object needs an enclosing provider context`);
      return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (
      (descriptor && (!("value" in descriptor) || descriptor.writable !== true)) ||
      (!descriptor && !Object.isExtensible(target))
    ) {
      report.issues.push(`${prefix}${key}: not writable`);
      return;
    }
    const original = current as Method;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- The wrapped method must retain its dynamic receiver.
    const owner = this;
    const owners = new Set([provider]);
    const wrapper: Method = function (...input: unknown[]): unknown {
      if (!owner.installed || !owner.options.enabled()) return Reflect.apply(original, this, input);
      const parent = currentScope();
      const id =
        parent && owners.has(parent.provider)
          ? parent.provider
          : owners.size === 1
            ? owners.values().next().value
            : undefined;
      if (id === undefined) return withoutScope(() => Reflect.apply(original, this, input));
      const scope =
        parent?.provider === id
          ? {
              ...parent,
              operation,
              policy: { ...parent.policy, operation },
            }
          : owner.options.scope(id, operation);
      const token = {};
      owner.active.add(token);
      let released = false;
      const release = (): void => {
        if (!released) {
          released = true;
          owner.active.delete(token);
        }
      };
      return withScope(scope, () => {
        try {
          const args = [...input];
          if (hasOptions) {
            const request = object(args[2]);
            const sessionId = request?.["sessionId"];
            if (typeof sessionId === "string") {
              owner.sessions.add(sessionId);
            }
            args[2] = owner.options.prepare(args[0], args[2], scope);
          }
          return scopedResult(Reflect.apply(original, this, args), scope, release);
        } catch (error) {
          release();
          throw error;
        }
      });
    };
    const patch: Patch = { target, key, original, wrapper, descriptor, owners };
    try {
      Object.defineProperty(
        target,
        key,
        descriptor
          ? { ...descriptor, value: wrapper }
          : {
              configurable: true,
              enumerable: false,
              writable: true,
              value: wrapper,
            },
      );
      const entries = this.patches.get(target) ?? new Map<string, Patch>();
      entries.set(key, patch);
      this.patches.set(target, entries);
      report.methods.push(prefix + key);
    } catch {
      report.issues.push(`${prefix}${key}: wrapping refused`);
    }
  }

  private restore(patch: Patch): void {
    if (patch.target[patch.key] !== patch.wrapper) return;
    try {
      if (patch.descriptor) Object.defineProperty(patch.target, patch.key, patch.descriptor);
      else Reflect.deleteProperty(patch.target, patch.key);
    } catch {
      /* Frozen/replaced by another extension: never force ownership. */
    }
  }

  uninstall(): void {
    this.installed = false;
    for (const entries of this.patches.values()) for (const patch of entries.values()) this.restore(patch);
    this.patches.clear();
    this.reports.clear();
    this.sessions.clear();
  }
}

/** Keep lazy iterators in scope without consuming/rebuilding provider events. */
function scopedResult(value: unknown, scope: RequestScope, release: () => void): unknown {
  const target = object(value);
  if (!target) {
    release();
    return value;
  }
  if (typeof target["then"] === "function") {
    void Promise.resolve(value).then(release, release);
    return value;
  }
  if (typeof target["result"] === "function") {
    try {
      void Promise.resolve(Reflect.apply(target["result"], target, [])).then(release, release);
    } catch (error) {
      release();
      throw error;
    }
  } else if (typeof target[Symbol.asyncIterator] !== "function" && typeof target["next"] !== "function") {
    release();
    return value;
  }
  return new Proxy(target, {
    get(source, key) {
      const member: unknown = Reflect.get(source, key, source);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) =>
        withScope(scope, () => {
          try {
            const result: unknown = Reflect.apply(member, source, args);
            if (key === Symbol.asyncIterator) return scopedResult(result, scope, release);
            if (key === "next" || key === "return" || key === "throw") {
              void Promise.resolve(result).then((entry) => {
                if (key !== "next" || object(entry)?.["done"] === true) release();
              }, release);
            }
            return result;
          } catch (error) {
            release();
            throw error;
          }
        });
    },
  });
}
