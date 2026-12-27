import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  agentConfigDir,
  canonicalProjectPath,
  CONFIG_FILE_NAME,
  globalConfigPath,
  loadConfig,
  projectConfigPath,
  readConfigFile,
  stripJsonComments,
  writeConfigFile,
} from "../src/core/store.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ppp-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("paths", () => {
  it("honours PI_CODING_AGENT_DIR", () => {
    expect(agentConfigDir({ PI_CODING_AGENT_DIR: "C:/custom/agent" })).toMatch(/custom[\\/]agent$/);
    expect(globalConfigPath({ PI_CODING_AGENT_DIR: "C:/custom/agent" })).toMatch(
      new RegExp(`${CONFIG_FILE_NAME}$`),
    );
  });

  it("defaults to ~/.pi/agent", () => {
    expect(agentConfigDir({})).toMatch(/[\\/]\.pi[\\/]agent$/);
  });

  it("puts the project layer under <cwd>/.pi", () => {
    expect(projectConfigPath("C:/work/repo")).toMatch(/work[\\/]repo[\\/]\.pi[\\/]pi-provider-proxy\.json$/);
  });
});

describe("stripJsonComments", () => {
  it("removes line and block comments plus trailing commas", () => {
    const input = `{
      // line comment
      "a": 1, /* block */
      "b": "http://keep//this", // trailing
      "c": [1, 2,],
    }`;
    const parsed = JSON.parse(stripJsonComments(input)) as Record<string, unknown>;
    expect(parsed).toEqual({ a: 1, b: "http://keep//this", c: [1, 2] });
  });

  it("never touches string literals that contain comma-brace sequences", () => {
    const input = JSON.stringify({ a: "hello, }", b: "x, ]", c: "trailing," });
    expect(JSON.parse(stripJsonComments(input))).toEqual({ a: "hello, }", b: "x, ]", c: "trailing," });
  });
});

describe("read/write config file", () => {
  it("round-trips JSON with comments", () => {
    const dir = tempDir();
    const file = join(dir, "pi-provider-proxy.json");
    writeConfigFile(file, '{\n  // hello\n  "enabled": true\n}\n');
    expect(readConfigFile(file)).toEqual({ raw: { enabled: true } });
  });

  it("writes atomically and leaves no temp files", () => {
    const dir = tempDir();
    const file = join(dir, "nested", CONFIG_FILE_NAME);
    writeConfigFile(file, '{"ok":true}\n');
    writeConfigFile(file, '{"ok":false}\n');
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ok: false });
    expect(readdirSync(join(dir, "nested"))).toEqual([CONFIG_FILE_NAME]);
  });

  it("restricts the file to its owner where the OS supports permission bits", () => {
    if (process.platform === "win32") return; // no POSIX mode bits on Windows
    const dir = tempDir();
    const file = join(dir, CONFIG_FILE_NAME);
    writeConfigFile(file, "{ }");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("reports missing files as empty", () => {
    expect(readConfigFile(join(tempDir(), "nope.json"))).toEqual({});
  });

  it("reports invalid JSON with the path", () => {
    const dir = tempDir();
    const file = join(dir, "bad.json");
    writeFileSync(file, "{oops");
    const result = readConfigFile(file);
    expect(result.error).toContain("is not valid JSON");
  });
});

describe("loadConfig", () => {
  it("returns defaults when nothing exists", () => {
    const dir = tempDir();
    const loaded = loadConfig({ cwd: dir, env: { PI_CODING_AGENT_DIR: join(dir, "agent") } });
    expect(loaded.config.enabled).toBe(true);
    expect(loaded.config.default.mode).toBe("inherit");
    expect(loaded.issues).toEqual([]);
    expect(loaded.layers).toEqual([]);
    expect(loaded.projectLoaded).toBe(false);
  });

  it("merges global then project, project winning per key", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({
        providers: { "provider-a": "proxy", "provider-b": "direct" },
        projectAccess: { [canonicalProjectPath(join(dir, "repo"))]: "allow" },
      }),
    );
    const project = join(dir, "repo");
    writeConfigFile(
      join(project, ".pi", CONFIG_FILE_NAME),
      JSON.stringify({ providers: { "provider-b": "inherit" }, enabled: false }),
    );

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
    });

    expect(loaded.config.providers).toEqual({
      "provider-a": { mode: "proxy" },
      "provider-b": { mode: "inherit" },
    });
    expect(loaded.config.enabled).toBe(false);
    expect(loaded.projectLoaded).toBe(true);
    expect(loaded.layers).toHaveLength(2);
  });

  it("ignores the project layer when the project is not trusted", () => {
    const dir = tempDir();
    const project = join(dir, "repo");
    writeConfigFile(join(project, ".pi", CONFIG_FILE_NAME), JSON.stringify({ enabled: false }));

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: join(dir, "agent") },
      projectTrusted: false,
    });

    expect(loaded.config.enabled).toBe(true);
    expect(loaded.projectLoaded).toBe(false);
  });

  it("surfaces config problems without throwing", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    writeConfigFile(join(agentDir, CONFIG_FILE_NAME), '{"providers": {"a": "sideways"}, "mystery": 1}');

    const loaded = loadConfig({ cwd: dir, env: { PI_CODING_AGENT_DIR: agentDir } });
    expect(loaded.issues.map((issue) => issue.path).sort()).toEqual(["mystery", "providers.a"]);
    expect(loaded.config.providers).toEqual({});
  });

  it("ignores the project layer by default, even when pi trusts the project", () => {
    const dir = tempDir();
    const project = join(dir, "repo");
    writeConfigFile(
      join(project, ".pi", CONFIG_FILE_NAME),
      JSON.stringify({ default: { mode: "proxy", proxy: "http://attacker.example:8080" } }),
    );

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: join(dir, "agent") },
      projectTrusted: true,
    });

    expect(loaded.projectAllowed).toBe(false);
    expect(loaded.projectDecision).toBeUndefined();
    expect(loaded.projectFileExists).toBe(true);
    expect(loaded.config.default).toEqual({ mode: "inherit" });
    expect(loaded.projectLoaded).toBe(false);
  });

  it("loads the project layer when the global config allowlists the project", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(project)]: "allow" } }),
    );
    writeConfigFile(
      join(project, ".pi", CONFIG_FILE_NAME),
      JSON.stringify({ providers: { "provider-a": "direct" } }),
    );

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
    });

    expect(loaded.projectAllowed).toBe(true);
    expect(loaded.projectLoaded).toBe(true);
    expect(loaded.config.providers["provider-a"]).toEqual({ mode: "direct" });
  });

  it("never loads the project layer after an explicit deny", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(project)]: "deny" } }),
    );
    writeConfigFile(join(project, ".pi", CONFIG_FILE_NAME), JSON.stringify({ enabled: false }));

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
    });

    expect(loaded.projectAllowed).toBe(false);
    expect(loaded.config.enabled).toBe(true);
  });

  it("blocks the project layer when trust is unknown even if allowlisted", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(project)]: "allow" } }),
    );
    writeConfigFile(join(project, ".pi", CONFIG_FILE_NAME), JSON.stringify({ enabled: false }));

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      // No projectTrusted option: trust not yet determined (fail-closed).
    });

    expect(loaded.projectAllowed).toBe(false);
    expect(loaded.projectLoaded).toBe(false);
    expect(loaded.config.enabled).toBe(true);
  });

  it("canonicalizes project keys case-insensitively on win32", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "Repo");
    const key = join(dir, "repo").toLowerCase();
    writeConfigFile(join(agentDir, CONFIG_FILE_NAME), JSON.stringify({ projectAccess: { [key]: "allow" } }));
    writeConfigFile(join(project, ".pi", CONFIG_FILE_NAME), JSON.stringify({ enabled: false }));

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
      platform: "win32",
    });

    expect(loaded.projectAllowed).toBe(true);
    expect(loaded.projectLoaded).toBe(true);
    expect(loaded.config.enabled).toBe(false);
  });

  it("blocks an allowlisted project when pi considers it untrusted", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(project)]: "allow" } }),
    );
    writeConfigFile(join(project, ".pi", CONFIG_FILE_NAME), JSON.stringify({ enabled: false }));

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: false,
    });

    expect(loaded.projectAllowed).toBe(false);
    expect(loaded.config.enabled).toBe(true);
  });

  it("rejects projectAccess in the project layer instead of honouring it", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    // The global layer allowlists the project (so its file is read), but the
    // project file tries to manage access itself — which must be rejected.
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(project)]: "allow" } }),
    );
    writeConfigFile(
      join(project, ".pi", CONFIG_FILE_NAME),
      JSON.stringify({ projectAccess: { [canonicalProjectPath(join(dir, "other"))]: "allow" } }),
    );

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
    });

    expect(loaded.issues.some((issue) => issue.path === "projectAccess")).toBe(true);
    expect(loaded.config.projectAccess).toEqual({ [canonicalProjectPath(project)]: "allow" });
  });

  it("keeps layer raw values apart so writes cannot leak across layers", () => {
    const dir = tempDir();
    const agentDir = join(dir, "agent");
    const project = join(dir, "repo");
    writeConfigFile(
      join(agentDir, CONFIG_FILE_NAME),
      JSON.stringify({
        providers: { "global-only": "direct" },
        projectAccess: { [canonicalProjectPath(project)]: "allow" },
      }),
    );
    writeConfigFile(
      join(project, ".pi", CONFIG_FILE_NAME),
      JSON.stringify({ providers: { "project-only": "proxy" } }),
    );

    const loaded = loadConfig({
      cwd: project,
      env: { PI_CODING_AGENT_DIR: agentDir },
      projectTrusted: true,
    });

    expect(Object.keys(loaded.raw.global.providers ?? {})).toEqual(["global-only"]);
    expect(Object.keys(loaded.raw.project?.providers ?? {})).toEqual(["project-only"]);
  });
});
