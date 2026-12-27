import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  GLOBAL_DISPATCHER_SYMBOL,
  LEGACY_GLOBAL_DISPATCHER_SYMBOL,
  peekGlobalDispatcher,
  readGlobalDispatcherSlots,
} from "../src/core/global-symbols.js";
import {
  resetUndiciCache,
  resolveUndici,
  resolveUndiciCached,
  undiciCandidates,
  type UndiciResolutionOptions,
} from "../src/core/undici.js";
import { UndiciResolutionError } from "../src/types.js";
import { createFakeDispatcher, createFakeUndici } from "./fixtures/fake-undici.js";

const tempDirs: string[] = [];

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** A throwaway directory tree shaped like an installed pi package. */
function piTree(): { entry: string; mainEntry: string; packageDir: string } {
  const root = mkdtempSync(join(tmpdir(), "ppp-pi-"));
  tempDirs.push(root);
  const packageDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent" }),
  );
  writeFileSync(join(packageDir, "dist", "index.js"), "export {};");
  writeFileSync(join(packageDir, "dist", "main.js"), "export {};");
  return {
    entry: join(packageDir, "dist", "index.js"),
    mainEntry: join(packageDir, "dist", "main.js"),
    packageDir,
  };
}

let tree: ReturnType<typeof piTree>;
let PI_ENTRY: string;

/** A throwaway directory holding a minimal `undici` package. */
function undiciPackage(): string {
  const root = mkdtempSync(join(tmpdir(), "ppp-undici-"));
  tempDirs.push(root);
  const dir = join(root, "undici");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "undici", version: "8.12.3", main: "index.js" }),
  );
  writeFileSync(join(dir, "index.js"), "export {};");
  return dir;
}

beforeAll(() => {
  tree = piTree();
  PI_ENTRY = tree.mainEntry;
});

function resolutionOptions(overrides: Partial<UndiciResolutionOptions> = {}): UndiciResolutionOptions {
  return {
    argv1: PI_ENTRY,
    env: {},
    readPackageName: (packageJsonPath) =>
      packageJsonPath.includes("@earendil-works") ? "@earendil-works/pi-coding-agent" : "other",
    ...overrides,
  };
}

describe("undiciCandidates", () => {
  it("prefers the explicit env override", () => {
    const candidates = undiciCandidates(
      resolutionOptions({ env: { PI_PROVIDER_PROXY_UNDICI: "/custom/undici/index.js" } }),
    );
    const [first] = candidates;
    expect(first?.reason).toBe("PI_PROVIDER_PROXY_UNDICI");
    expect(first?.anchor).toContain("undici");
  });

  it("includes PI_PACKAGE_DIR, the pi entry script and the package directory", () => {
    const candidates = undiciCandidates(resolutionOptions({ env: { PI_PACKAGE_DIR: "/opt/pi-1.5.0" } }));
    const reasons = candidates.map((candidate) => candidate.reason);
    expect(reasons).toContain("PI_PACKAGE_DIR");
    expect(reasons).toContain("pi entry script");
    expect(reasons).toContain("pi package directory");
  });

  it("ends with the extension's own package, which may follow package.json", () => {
    const candidates = undiciCandidates({ argv1: "", env: {} });
    const last = candidates.at(-1);
    expect(last?.reason).toBe("pi-provider-proxy dependency");
    expect(last?.allowPackageEntry).toBe(true);
    expect(last?.anchor).toMatch(/[\\/]core[\\/]undici\.[jt]s$/);
  });

  it("walks up from the entry script to the pi package", () => {
    const candidates = undiciCandidates({ argv1: tree.mainEntry, env: {} });
    expect(candidates.map((candidate) => candidate.anchor)).toEqual([
      tree.mainEntry,
      join(tree.packageDir, "dist", "index.js"),
      expect.any(String),
    ]);
  });

  it("defaults to the running process entry script", () => {
    const candidates = undiciCandidates({ env: {} });
    expect(candidates[0]?.reason).toBe("pi entry script");
  });

  it("still offers the packaged dependency without an entry script", () => {
    const candidates = undiciCandidates({ argv1: "", env: {} });
    expect(candidates.map((candidate) => candidate.reason)).toEqual(["pi-provider-proxy dependency"]);
  });
});

describe("resolveUndici", () => {
  it("returns the first loadable undici module", async () => {
    const fake = createFakeUndici();
    const loadModule = vi.fn(() => Promise.resolve(fake.module));

    const resolution = await resolveUndici(
      resolutionOptions({
        loadModule,
        resolveFromAnchor: () => "/fake/undici/index.js",
      }),
    );

    expect(resolution.module).toBe(fake.module);
    expect(resolution.path).toBe("/fake/undici/index.js");
    expect(loadModule).toHaveBeenCalledTimes(1);
  });

  it("skips anchors that do not resolve and keeps looking", async () => {
    const fake = createFakeUndici();
    const resolveFromAnchor = vi.fn((anchor: string) =>
      anchor.includes("pi-coding-agent") ? "/fake/undici/index.js" : undefined,
    );

    const resolution = await resolveUndici(
      resolutionOptions({ loadModule: () => Promise.resolve(fake.module), resolveFromAnchor }),
    );
    expect(resolution.path).toBe("/fake/undici/index.js");
  });

  it("skips modules that are not undici", async () => {
    const fake = createFakeUndici();
    let call = 0;
    const loadModule = vi.fn(() => {
      call += 1;
      return Promise.resolve(call === 1 ? { nope: true } : { default: fake.module });
    });

    const resolution = await resolveUndici(
      resolutionOptions({
        loadModule,
        resolveFromAnchor: (anchor) => `/fake/${String(anchor.length)}/undici/index.js`,
      }),
    );
    expect(resolution.module).toBe(fake.module);
    expect(loadModule).toHaveBeenCalledTimes(2);
  });

  it("throws with every attempt listed", async () => {
    await expect(
      resolveUndici(
        resolutionOptions({
          loadModule: () => Promise.reject(new Error("cannot import")),
          resolveFromAnchor: () => "/fake/undici/index.js",
        }),
      ),
    ).rejects.toBeInstanceOf(UndiciResolutionError);

    const failure: unknown = await resolveUndici(
      resolutionOptions({
        argv1: "",
        resolveFromAnchor: () => undefined,
      }),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(failure).toBeInstanceOf(UndiciResolutionError);
    expect((failure as UndiciResolutionError).message).toMatch(/Could not resolve/);
  });

  it("ignores a bare-specifier resolve result from a pi-side anchor", async () => {
    // Bun returns the specifier unchanged instead of an absolute path; that hit
    // says nothing about pi's own instance, so it must not be trusted.
    const fake = createFakeUndici();
    const loadModule = vi.fn(() => Promise.resolve(fake.module));
    const resolveFromAnchor = vi.fn((anchor: string) =>
      anchor.includes("pi-coding-agent") ? "undici" : "/fake/undici/index.js",
    );

    const resolution = await resolveUndici(
      resolutionOptions({ loadModule, resolveFromAnchor, argv1: join(tree.packageDir, "dist", "index.js") }),
    );

    expect(resolution.path).toBe("/fake/undici/index.js");
  });

  it("follows undici/package.json to the packaged entry when Bun only offers its stub", async () => {
    // Bun answers `resolve("undici")` with its built-in stub; the package.json
    // subpath is the only way to the real, loadable files.
    const dir = undiciPackage();
    const manifestPath = join(dir, "package.json");
    const entry = join(dir, "index.js");
    const fake = createFakeUndici();
    const resolveFromAnchor = vi.fn((_anchor: string, specifier: string) =>
      specifier === "undici" ? "undici" : manifestPath,
    );
    const loadModule = vi.fn((target: string) => {
      expect(target).toBe(entry);
      return Promise.resolve(fake.module);
    });

    const resolution = await resolveUndici(
      resolutionOptions({ argv1: "", env: {}, loadModule, resolveFromAnchor }),
    );

    expect(resolution.module).toBe(fake.module);
    expect(resolution.path).toBe(entry);
  });

  it("rejects undici classes that only exist but have no dispatcher API", async () => {
    // Bun's built-in stub: callable constructors without a dispatcher prototype.
    function Stub(): Record<string, unknown> {
      return {};
    }
    const stub = {
      Dispatcher: Stub,
      Agent: Stub,
      ProxyAgent: Stub,
      getGlobalDispatcher: () => ({ dispatch: () => true }),
      setGlobalDispatcher: () => undefined,
    };
    const fake = createFakeUndici();
    let call = 0;
    const loadModule = vi.fn(() => {
      call += 1;
      return Promise.resolve(call === 1 ? stub : fake.module);
    });

    const resolution = await resolveUndici(
      resolutionOptions({
        loadModule,
        resolveFromAnchor: (anchor) => `/fake/${String(anchor.length)}/undici/index.js`,
      }),
    );

    expect(resolution.module).toBe(fake.module);
    expect(loadModule).toHaveBeenCalledTimes(2);
  });

  it("reports whether pi's dispatcher slot is already populated", async () => {
    const fake = createFakeUndici();
    const previous = peekGlobalDispatcher();
    (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_DISPATCHER_SYMBOL] = createFakeDispatcher("pi");

    try {
      const resolution = await resolveUndici(
        resolutionOptions({
          loadModule: () => Promise.resolve(fake.module),
          resolveFromAnchor: () => "/fake/undici/index.js",
        }),
      );
      expect(resolution.affectsPi).toBe(true);
    } finally {
      (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_DISPATCHER_SYMBOL] = previous;
    }
  });

  it("restores the dispatcher slots when importing the module mutates them", async () => {
    const fake = createFakeUndici();
    const before = readGlobalDispatcherSlots();
    const slots = globalThis as unknown as Record<symbol, unknown>;

    const resolution = await resolveUndici(
      resolutionOptions({
        loadModule: () => {
          // Simulate the module-level side effect: a fresh undici copy fills an
          // empty current slot with a default agent and mirrors the legacy slot.
          slots[GLOBAL_DISPATCHER_SYMBOL] = createFakeDispatcher("auto-installed");
          slots[LEGACY_GLOBAL_DISPATCHER_SYMBOL] = createFakeDispatcher("wrapper");
          return Promise.resolve(fake.module);
        },
        resolveFromAnchor: () => "/fake/undici/index.js",
      }),
    );

    expect(resolution.module).toBe(fake.module);
    expect(readGlobalDispatcherSlots().current).toBe(before.current);
    expect(readGlobalDispatcherSlots().legacy).toBe(before.legacy);
  });

  it("falls back to the legacy dispatcher slot used by undici 7", () => {
    const slots = globalThis as unknown as Record<symbol, unknown>;
    const v2 = slots[GLOBAL_DISPATCHER_SYMBOL];
    const v1 = slots[LEGACY_GLOBAL_DISPATCHER_SYMBOL];
    const legacy = createFakeDispatcher("undici7");

    try {
      slots[GLOBAL_DISPATCHER_SYMBOL] = undefined;
      slots[LEGACY_GLOBAL_DISPATCHER_SYMBOL] = legacy;
      expect(peekGlobalDispatcher()).toBe(legacy);

      const current = createFakeDispatcher("undici8");
      slots[GLOBAL_DISPATCHER_SYMBOL] = current;
      expect(peekGlobalDispatcher()).toBe(current);
    } finally {
      slots[GLOBAL_DISPATCHER_SYMBOL] = v2;
      slots[LEGACY_GLOBAL_DISPATCHER_SYMBOL] = v1;
    }
  });
});

describe("resolveUndiciCached", () => {
  it("loads once and can be reset", async () => {
    resetUndiciCache();
    const fake = createFakeUndici();
    const loadModule = vi.fn(() => Promise.resolve(fake.module));
    const options = resolutionOptions({ loadModule, resolveFromAnchor: () => "/fake/undici/index.js" });

    await resolveUndiciCached(options);
    await resolveUndiciCached(options);
    expect(loadModule).toHaveBeenCalledTimes(1);

    resetUndiciCache();
    await resolveUndiciCached(options);
    expect(loadModule).toHaveBeenCalledTimes(2);
  });

  it("does not cache failures", async () => {
    resetUndiciCache();
    const options = resolutionOptions({ argv1: "", resolveFromAnchor: () => undefined });
    await expect(resolveUndiciCached(options)).rejects.toBeInstanceOf(UndiciResolutionError);
    await expect(resolveUndiciCached(options)).rejects.toBeInstanceOf(UndiciResolutionError);
  });
});
