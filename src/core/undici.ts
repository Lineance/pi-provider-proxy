import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  isDispatcherLike,
  peekGlobalDispatcher,
  readGlobalDispatcherSlots,
  restoreGlobalDispatcherSlots,
} from "./global-symbols.js";
import { UndiciResolutionError, type UndiciModule, type UndiciResolution } from "../types.js";

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const MAX_WALK_UP = 8;

export interface UndiciResolutionOptions {
  /** Entry script of the running pi process (`process.argv[1]`). */
  argv1?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
  /** Injectable loader; defaults to a dynamic `import()` of the file URL. */
  loadModule?: ((path: string) => Promise<unknown>) | undefined;
  /** Injectable resolver; defaults to `createRequire(anchor).resolve`. */
  resolveFromAnchor?: ((anchor: string, specifier: string) => string | undefined) | undefined;
  /** Injectable package-name reader used while walking up from `argv1`. */
  readPackageName?: ((packageJsonPath: string) => string | undefined) | undefined;
}

/** One place we try to resolve `undici` from. */
export interface UndiciCandidate {
  /** File or directory used as the `createRequire` anchor. */
  anchor: string;
  /** Human readable explanation, used in diagnostics. */
  reason: string;
  /**
   * Follow a non-absolute answer through `undici/package.json` to the real
   * package entry. Only the extension's own anchor may do this.
   *
   * Bun answers both `resolve("undici")` and `Bun.resolveSync("undici")` with
   * its own built-in `undici` stub, which has no working dispatchers at all —
   * but `undici/package.json` is resolved as a normal file.
   */
  allowPackageEntry?: boolean;
}

/** This module's own file: the last-resort anchor for the packaged undici. */
const OWN_MODULE_PATH = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return undefined;
  }
})();

function defaultReadPackageName(packageJsonPath: string): string | undefined {
  try {
    const raw = readFileSync(packageJsonPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const name = (parsed as Record<string, unknown>)["name"];
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

function defaultResolveFromAnchor(anchor: string, specifier: string): string | undefined {
  try {
    return createRequire(anchor).resolve(specifier);
  } catch {
    return undefined;
  }
}

/**
 * Build the ordered list of places to resolve `undici` from.
 *
 * Order matters: pi's own tree first (same instance pi uses), then the pi
 * package directory overrides, then the entry script itself.
 */
export function undiciCandidates(options: UndiciResolutionOptions = {}): UndiciCandidate[] {
  const env = options.env ?? process.env;
  const readPackageName = options.readPackageName ?? defaultReadPackageName;
  const candidates: UndiciCandidate[] = [];
  const seen = new Set<string>();

  const push = (anchor: string, reason: string): void => {
    const normalized = resolvePath(anchor);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push({ anchor: normalized, reason });
  };

  const explicit = env["PI_PROVIDER_PROXY_UNDICI"]?.trim();
  if (explicit) push(explicit, "PI_PROVIDER_PROXY_UNDICI");

  const packageDir = env["PI_PACKAGE_DIR"]?.trim();
  if (packageDir) push(join(packageDir, "dist", "index.js"), "PI_PACKAGE_DIR");

  // Default to the running process: pi is launched as `node <pi>/dist/index.js`.
  const argv1 = (options.argv1 ?? process.argv[1])?.trim();
  if (argv1) {
    const entry = resolvePath(argv1);
    push(entry, "pi entry script");

    let dir = dirname(entry);
    for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
      const packageJsonPath = join(dir, "package.json");
      if (existsSync(packageJsonPath) && readPackageName(packageJsonPath) === PI_PACKAGE_NAME) {
        push(join(dir, "dist", "index.js"), "pi package directory");
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  // Last resort: the own package. This works when pi is a standalone Bun binary
  // whose undici is embedded (pi 1.6+), because `undici` is a real dependency
  // and dispatchers interoperate through undici's globalThis symbol.
  if (OWN_MODULE_PATH !== undefined) {
    const ownAnchor = resolvePath(OWN_MODULE_PATH);
    const existing = candidates.find((candidate) => candidate.anchor === ownAnchor);
    if (existing !== undefined) {
      existing.allowPackageEntry = true;
    } else {
      candidates.push({
        anchor: ownAnchor,
        reason: "pi-provider-proxy dependency",
        allowPackageEntry: true,
      });
    }
  }

  return candidates;
}

/** True for a specifier that is not a loadable file path. */
function isBareSpecifier(resolved: string): boolean {
  if (resolved.startsWith("file:")) return false;
  return !isAbsolute(resolved);
}

function readJsonObject(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Follow `undici/package.json` to the package's real entry file.
 *
 * Bun only takes this route: its built-in `undici` shadows the installed
 * package for every bare specifier, but the `package.json` subpath is resolved
 * on disk.
 */
function packagedEntry(
  anchor: string,
  resolveFromAnchor: (anchor: string, specifier: string) => string | undefined,
): string | undefined {
  const manifestPath = resolveFromAnchor(anchor, "undici/package.json");
  if (!manifestPath || isBareSpecifier(manifestPath) || !existsSync(manifestPath)) return undefined;

  const manifest = readJsonObject(manifestPath);
  const main = typeof manifest?.["main"] === "string" ? manifest["main"] : "index.js";
  const entry = resolvePath(dirname(manifestPath), main);
  return existsSync(entry) ? entry : undefined;
}

/** Resolve one candidate to a loadable file path. */
function resolveCandidate(
  candidate: UndiciCandidate,
  resolveFromAnchor: (anchor: string, specifier: string) => string | undefined,
): { resolved: string } | { attempt: string } {
  const resolved = resolveFromAnchor(candidate.anchor, "undici");
  if (resolved && !isBareSpecifier(resolved)) return { resolved };

  if (resolved && candidate.allowPackageEntry === true) {
    const entry = packagedEntry(candidate.anchor, resolveFromAnchor);
    if (entry !== undefined) return { resolved: entry };
    return {
      attempt: `${candidate.reason} (${candidate.anchor}): only Bun's built-in undici stub resolved, and undici/package.json did not lead to a file`,
    };
  }

  if (!resolved) {
    return { attempt: `${candidate.reason} (${candidate.anchor}): undici not resolvable` };
  }
  // Bun reports its built-in stub as a bare specifier; that is not pi's copy.
  return {
    attempt: `${candidate.reason} (${candidate.anchor}): resolve returned the bare specifier ${JSON.stringify(resolved)}`,
  };
}

function isModuleLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Agent classes must actually implement the dispatcher API, not just exist. */
function hasDispatcherPrototype(value: unknown): boolean {
  return typeof value === "function" && isDispatcherLike((value as { prototype?: unknown }).prototype);
}

function asUndiciModule(loaded: unknown): UndiciModule | undefined {
  const candidates: unknown[] = [loaded];
  if (isModuleLike(loaded)) candidates.push(loaded["default"]);

  for (const candidate of candidates) {
    if (!isModuleLike(candidate)) continue;
    const { Dispatcher, Agent, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } = candidate;
    // The prototype check rejects Bun's built-in `undici` stub, whose classes
    // are constructors without `dispatch`/`close`/`destroy`.
    if (
      typeof Dispatcher === "function" &&
      hasDispatcherPrototype(Agent) &&
      hasDispatcherPrototype(ProxyAgent) &&
      typeof getGlobalDispatcher === "function" &&
      typeof setGlobalDispatcher === "function"
    ) {
      return candidate as unknown as UndiciModule;
    }
  }
  return undefined;
}

/**
 * Resolve the undici instance pi itself uses, falling back to the copy this
 * package depends on.
 *
 * pi 1.6+ is a standalone Bun binary whose undici lives inside the executable,
 * so it cannot be loaded from disk at all. The packaged copy covers that case:
 * undici keeps the process-wide dispatcher in `globalThis` under
 * `Symbol.for("undici.globalDispatcher.2")`, and every copy reads and writes the
 * same slot, so a dispatcher installed from here drives undici consumers.
 * A native host fetch needs the separate provider-scoped fetch bridge.
 */
export async function resolveUndici(options: UndiciResolutionOptions = {}): Promise<UndiciResolution> {
  const resolveFromAnchor = options.resolveFromAnchor ?? defaultResolveFromAnchor;
  const loadModule = options.loadModule ?? ((path: string) => import(pathToFileURL(path).href));
  const candidates = undiciCandidates(options);
  const attempts: string[] = [];
  const tried = new Set<string>();

  for (const candidate of candidates) {
    const outcome = resolveCandidate(candidate, resolveFromAnchor);
    if ("attempt" in outcome) {
      attempts.push(outcome.attempt);
      continue;
    }

    const { resolved } = outcome;
    if (tried.has(resolved)) continue;
    tried.add(resolved);

    const slotsBefore = readGlobalDispatcherSlots();
    let loaded: unknown;
    try {
      loaded = await loadModule(resolved);
    } catch (error) {
      attempts.push(`${candidate.reason} (${resolved}): import failed: ${errorMessage(error)}`);
      continue;
    }
    // Importing a fresh undici copy has a module-level side effect: an empty
    // current slot is auto-filled with a default Agent and the legacy slot is
    // mirrored. Restore the pre-load values so resolving a fallback copy never
    // disturbs a dispatcher another generation (or pi) already installed.
    restoreGlobalDispatcherSlots(slotsBefore);

    const module = asUndiciModule(loaded);
    if (!module) {
      attempts.push(`${candidate.reason} (${resolved}): not a usable undici module`);
      continue;
    }

    return {
      module,
      path: resolved,
      affectsPi: isDispatcherLike(peekGlobalDispatcher()),
    };
  }

  throw new UndiciResolutionError(
    "Could not resolve a usable undici instance. Set PI_PROVIDER_PROXY_UNDICI to an absolute undici entry file, or reinstall pi-provider-proxy so its undici dependency is present.",
    attempts,
  );
}

/** Human readable error message for logs and diagnostics. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

let cached: Promise<UndiciResolution> | undefined;

/** Resolve once per process; failures are not cached so `/proxy reload` can retry. */
export async function resolveUndiciCached(options: UndiciResolutionOptions = {}): Promise<UndiciResolution> {
  cached ??= resolveUndici(options).catch((error: unknown) => {
    cached = undefined;
    throw error;
  });
  return cached;
}

/** Reset the process cache. Test-only. */
export function resetUndiciCache(): void {
  cached = undefined;
}
