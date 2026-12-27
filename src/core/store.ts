/**
 * Config file IO: paths, tolerant reads, atomic writes.
 *
 * Two layers, later wins:
 *   1. `<agent dir>/pi-provider-proxy.json`   (always)
 *   2. `<cwd>/.pi/pi-provider-proxy.json`     (only when the project is trusted)
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  buildConfig,
  parseConfigLayer,
  type Config,
  type ConfigIssue,
  type ConfigLayer,
  type ProjectAccess,
  type RawConfig,
} from "./config.js";

export const CONFIG_FILE_NAME = "pi-provider-proxy.json";

/** pi's agent/config directory (`PI_CODING_AGENT_DIR` overrides `~/.pi/agent`). */
export function agentConfigDir(env: Record<string, string | undefined> = process.env): string {
  const override = env["PI_CODING_AGENT_DIR"]?.trim();
  if (override) return resolve(override);
  return join(homedir(), ".pi", "agent");
}

export function globalConfigPath(env: Record<string, string | undefined> = process.env): string {
  return join(agentConfigDir(env), CONFIG_FILE_NAME);
}

export function projectConfigPath(cwd: string): string {
  return join(resolve(cwd), ".pi", CONFIG_FILE_NAME);
}

/**
 * Canonical key for a project directory, used by the `projectAccess` map.
 * Case-folded on Windows so `C:\Code` and `c:\code` land on the same entry.
 * Only lexical resolution: symlink/junction/subst variants do not match and
 * stay fail-closed (the layer simply does not load).
 */
export function canonicalProjectPath(cwd: string, platform: string = process.platform): string {
  const resolved = resolve(cwd);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export interface ReadFileResult {
  /** Parsed JSON body, `undefined` when the file does not exist. */
  raw?: unknown;
  /** Set when the file exists but cannot be read/parsed. */
  error?: string;
}

export function readConfigFile(path: string): ReadFileResult {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { error: `cannot read ${path}: ${String(error)}` };
  }

  const stripped = stripJsonComments(text);
  if (stripped.trim() === "") return { raw: {} };
  try {
    return { raw: JSON.parse(stripped) as unknown };
  } catch (error) {
    return { error: `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Allow `//` and `/* *\/` comments plus trailing commas in config files. */
export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    const next = input[index + 1] ?? "";

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        out += char;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next;
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }
    out += char;
  }

  return removeTrailingCommas(out);
}

/**
 * Drop `,` directly before `}` / `]`, ignoring whitespace — but never inside a
 * string literal, so values like `"hello, }"` survive untouched.
 */
function removeTrailingCommas(input: string): string {
  let out = "";
  let inString = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] ?? "";
    if (inString) {
      out += char;
      if (char === "\\") {
        out += input[index + 1] ?? "";
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let lookahead = index + 1;
      while (lookahead < input.length && /\s/.test(input[lookahead] ?? "")) lookahead += 1;
      const next = input[lookahead];
      if (next === "}" || next === "]") continue;
    }
    out += char;
  }

  return out;
}

/** Atomic write: temp file in the same directory, then rename. Owner-only on Unix. */
export function writeConfigFile(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  writeFileSync(temp, body, { encoding: "utf8", mode: 0o600 });
  try {
    // Belt and braces: mode can be ignored by exotic filesystems, and proxy
    // URLs may carry credentials.
    chmodSync(temp, 0o600);
  } catch {
    // Filesystems without chmod: keep going rather than fail the write.
  }
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export interface LoadConfigOptions {
  cwd: string;
  env?: Record<string, string | undefined> | undefined;
  /**
   * pi's trust decision for the project. Only `true` allows the layer; the
   * default (`undefined`, trust not yet determined) and `false` both block it.
   */
  projectTrusted?: boolean | undefined;
  /** Platform used for `projectAccess` key canonicalization; injectable for tests. */
  platform?: string | undefined;
}

export interface LoadedConfig {
  config: Config;
  issues: ConfigIssue[];
  /** Layers that contributed at least one value. */
  layers: string[];
  globalPath: string;
  projectPath: string;
  projectLoaded: boolean;
  /** True when the project layer may be read and written (allow + trusted). */
  projectAllowed: boolean;
  /** The global config's `projectAccess` decision for this directory. */
  projectDecision: ProjectAccess | undefined;
  /** A project config file exists on disk (whether or not it was read). */
  projectFileExists: boolean;
  /** pi's trust decision as passed in (`undefined` = never asked). */
  projectTrusted: boolean | undefined;
  /** Issues from reading files (vs parsing), preserved across layer edits. */
  readIssues: ConfigIssue[];
  /** Each layer's own values, so writes never leak across layers. */
  raw: { global: RawConfig; project: RawConfig | undefined };
}

/**
 * Read both layers and produce the effective config. Never throws.
 *
 * The project layer is **opt-in per directory**: it loads only when the global
 * config allowlists the directory under `projectAccess` *and* pi trusts the
 * project (`projectTrusted === true`; trust unknown is treated as untrusted).
 * pi's trust prompt never engages for this file alone (it is not a
 * trust-requiring resource), so without the explicit allowlist a cloned
 * repository could otherwise redirect traffic just by shipping the file.
 */
export function loadConfig(options: LoadConfigOptions): LoadedConfig {
  const env = options.env ?? process.env;
  const globalPath = globalConfigPath(env);
  const projectPath = projectConfigPath(options.cwd);
  const readIssues: ConfigIssue[] = [];
  const layers: ConfigLayer[] = [];

  const globalFile = readConfigFile(globalPath);
  let globalRaw: RawConfig = {};
  if (globalFile.error !== undefined) {
    readIssues.push({ path: "", message: globalFile.error });
  } else if (globalFile.raw !== undefined) {
    const parsed = parseConfigLayer(globalFile.raw, globalPath, { allowProjectAccess: true });
    for (const issue of parsed.issues) {
      readIssues.push({ path: issue.path, message: `${globalPath}: ${issue.message}` });
    }
    globalRaw = parsed.value;
    if (Object.keys(parsed.value).length > 0) {
      layers.push({ label: globalPath, raw: parsed.value, allowProjectAccess: true });
    }
  }

  const platform = options.platform ?? process.platform;
  const decision = globalRaw.projectAccess?.[canonicalProjectPath(options.cwd, platform)];
  const projectAllowed = decision === "allow" && options.projectTrusted === true;

  const projectFile = projectAllowed ? readConfigFile(projectPath) : {};
  const projectFileExists =
    projectFile.raw !== undefined ||
    projectFile.error !== undefined ||
    (!projectAllowed && existsSync(projectPath));

  let projectRaw: RawConfig | undefined;
  if (projectAllowed) {
    if (projectFile.error !== undefined) {
      readIssues.push({ path: "", message: projectFile.error });
    } else if (projectFile.raw !== undefined) {
      // A project must never grant itself access: parse without projectAccess.
      const parsed = parseConfigLayer(projectFile.raw, projectPath, { allowProjectAccess: false });
      for (const issue of parsed.issues) {
        readIssues.push({ path: issue.path, message: `${projectPath}: ${issue.message}` });
      }
      projectRaw = parsed.value;
      if (Object.keys(parsed.value).length > 0) layers.push({ label: projectPath, raw: parsed.value });
    }
  }

  const built = buildConfig(layers);
  return {
    config: built.config,
    issues: [...readIssues, ...built.issues],
    layers: built.layers,
    globalPath,
    projectPath,
    projectLoaded: built.layers.includes(projectPath),
    projectAllowed,
    projectDecision: decision,
    projectFileExists,
    projectTrusted: options.projectTrusted,
    readIssues,
    raw: { global: globalRaw, project: projectRaw },
  };
}
