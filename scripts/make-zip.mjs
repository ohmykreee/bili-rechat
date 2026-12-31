import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const sourceDir = path.join(root, "release", "win-unpacked");
const targetZip = path.join(
  root,
  "release",
  `bili-rechat-${pkg.version}-win-x64.zip`,
);

if (!fs.existsSync(path.join(sourceDir, "start.exe"))) {
  console.error("release/win-unpacked/start.exe not found. Run pnpm package first.");
  process.exit(1);
}
fs.rmSync(targetZip, { force: true });

const escapePowerShell = (value) => value.replace(/'/g, "''");
const command = [
  "$ErrorActionPreference = 'Stop'",
  `Compress-Archive -Path '${escapePowerShell(path.join(sourceDir, "*"))}' -DestinationPath '${escapePowerShell(targetZip)}' -CompressionLevel Optimal`,
].join("; ");
const result = spawnSync(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-Command", command],
  { stdio: "inherit" },
);
if (result.status !== 0) {
  console.error("failed to create zip archive");
  process.exit(result.status ?? 1);
}
console.log(`created ${targetZip}`);
