/** Pinned official Pi binary, verified before extraction/execution; never installed. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EnvHttpProxyAgent, fetch } from "undici";

const version = "1.12.0";
const assets = {
  "win32-x64": ["pi-windows-x64.zip", "e5a6085dabaeb534bf3893efab2976c56513dc14b61434e8e70c62af624950ee"],
  "win32-arm64": ["pi-windows-arm64.zip", "db7358c9f332f7e722cc9fc5a28c399e9943cecac97562cb0a96e956890a29c1"],
  "linux-x64": ["pi-linux-x64.tar.gz", "993e539ef8b49a0b90e6ea2bf343521af1f340917e4bbeef66c30b71711a0966"],
  "linux-arm64": [
    "pi-linux-arm64.tar.gz",
    "5c3c02ebf6df79153b7dba9642b57f42868e00bc6439f43c258b80bb6ac270b7",
  ],
  "darwin-x64": ["pi-darwin-x64.tar.gz", "9f80ba641a765dbc97279397f41b635e0a2888094fca70031c132852756e6bcb"],
  "darwin-arm64": [
    "pi-darwin-arm64.tar.gz",
    "fbf4a8baf545d3f020c75f69bc4a4222ccad5c30a526c17d54716d7c7069f208",
  ],
};
const asset = assets[`${process.platform}-${process.arch}`];
if (!asset) throw new Error("unsupported standalone smoke platform");
const directory = await mkdtemp(join(tmpdir(), "ppp-binary-"));
const downloadAgent = new EnvHttpProxyAgent({ proxyTunnel: true });
async function executable(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isFile() && entry.name === (process.platform === "win32" ? "pi.exe" : "pi")) return path;
    if (entry.isDirectory()) {
      const nested = await executable(path);
      if (nested) return nested;
    }
  }
}
try {
  const [name, digest] = asset;
  const url = `https://github.com/earendil-works/pi/releases/download/v${version}/${name}`;
  const source = join(directory, name),
    destination = join(directory, "extracted");
  try {
    // curl also honors platform proxy/certificate integration on Windows.
    execFileSync(
      "curl",
      ["-fsSL", "--retry", "2", "--connect-timeout", "15", "--max-time", "120", "--output", source, url],
      { timeout: 150000 },
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const response = await fetch(url, { signal: AbortSignal.timeout(120000), dispatcher: downloadAgent });
    if (!response.ok) throw new Error(`standalone download returned HTTP ${response.status}`);
    await writeFile(source, Buffer.from(await response.arrayBuffer()));
  }
  const archive = await readFile(source);
  if (createHash("sha256").update(archive).digest("hex") !== digest)
    throw new Error("standalone archive checksum mismatch");
  await mkdir(destination);
  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:PI_SMOKE_ARCHIVE, $env:PI_SMOKE_EXTRACTED)",
      ],
      {
        env: { ...process.env, PI_SMOKE_ARCHIVE: source, PI_SMOKE_EXTRACTED: destination },
        timeout: 60000,
      },
    );
  } else execFileSync("tar", ["-xzf", source, "-C", destination], { timeout: 60000 });
  const binary = await executable(destination);
  if (!binary) throw new Error("standalone archive contains no Pi executable");
  execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "pi-smoke.mjs")], {
    env: { ...process.env, PI_SMOKE_BIN: binary },
    stdio: "inherit",
    timeout: 60000,
  });
} finally {
  await downloadAgent.close();
  if (process.env.PI_SMOKE_KEEP_ARTIFACTS === "1")
    process.stdout.write(`standalone debug artifacts: ${directory}\n`);
  else await rm(directory, { recursive: true, force: true });
}
