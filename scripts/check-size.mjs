/**
 * Package size guard.
 *
 * The published tarball must stay tiny: dependencies install separately, and
 * nothing inside `undici` is bundled into `dist/`. A jump in size almost always
 * means something heavy (or a stray node_modules) leaked into `dist/`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MAX_TARBALL_BYTES = 200 * 1024;
const MAX_FILES = 140;

const manifest = JSON.parse(readFileSync("package.json", "utf8"));

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Parse the JSON document out of npm's output, tolerating leading noise. */
function parseJsonOutput(output) {
  try {
    return JSON.parse(output);
  } catch {
    const starts = [output.indexOf("{"), output.indexOf("[")].filter((index) => index >= 0);
    const end = Math.max(output.lastIndexOf("}"), output.lastIndexOf("]"));
    if (starts.length === 0 || end === -1) return undefined;
    try {
      return JSON.parse(output.slice(Math.min(...starts), end + 1));
    } catch {
      return undefined;
    }
  }
}

function packReport() {
  const npmCli = process.env["npm_execpath"];
  // --ignore-scripts keeps the `prepare` script from running during pack.
  const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const output = npmCli
    ? execFileSync(process.execPath, [npmCli, ...args], { encoding: "utf8" })
    : execFileSync("npm", args, { encoding: "utf8", shell: process.platform === "win32" });

  const parsed = parseJsonOutput(output);
  if (parsed === undefined) fail(`unexpected npm pack output (cannot parse): ${output.slice(0, 400)}`);
  // npm < 11.7 wraps the report in an array; newer npm returns an object keyed
  // by package name. Accept both shapes.
  const report = Array.isArray(parsed) ? parsed[0] : (parsed?.[manifest.name] ?? Object.values(parsed)[0]);
  if (report === undefined || typeof report !== "object") {
    fail(`unexpected npm pack output (no report): ${output.slice(0, 400)}`);
  }
  return report;
}

const report = packReport();
const size = report.size;
const files = report.files.map((file) => file.path);

if (size > MAX_TARBALL_BYTES) fail(`tarball is ${size} bytes, budget is ${MAX_TARBALL_BYTES}`);
if (files.length > MAX_FILES) fail(`tarball has ${files.length} files, budget is ${MAX_FILES}`);

const forbidden = files.filter(
  (path) => path.startsWith("node_modules/") || path.startsWith("src/") || path.startsWith("test/"),
);
if (forbidden.length > 0) fail(`forbidden files in tarball: ${forbidden.join(", ")}`);

for (const required of [
  "dist/index.js",
  "dist/index.d.ts",
  "schema.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
]) {
  if (!files.includes(required)) fail(`${required} is missing from the tarball — run npm run build first`);
}

// Dispatcher fallback plus the two explicitly declared scoped HTTP bridge agents.
// Host Pi packages must remain peers, never bundled runtime dependencies.
const runtimeDependencies = Object.keys(manifest.dependencies ?? {});
const allowedDependencies = new Set(["undici", "http-proxy-agent", "https-proxy-agent"]);
const unexpected = runtimeDependencies.filter((name) => !allowedDependencies.has(name));
if (unexpected.length > 0) {
  fail(
    `unexpected runtime dependencies: ${unexpected.join(", ")} (only dispatcher/HTTP bridge dependencies are allowed)`,
  );
}

const distFiles = readdirSync(join("dist")).length;
process.stdout.write(
  `tarball ${size} bytes, ${files.length} files (${distFiles} in dist/), budget ${MAX_TARBALL_BYTES}\n`,
);
