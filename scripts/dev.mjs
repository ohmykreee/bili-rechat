import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataFolder = path.join(root, ".dev-data");
const rechatCandidates = [
  process.env.BILI_RECHAT_BIN,
  path.join(root, "..", "live-rechat", "dist", "bili-rechat.exe"),
  path.join(root, "vendor", "rechat", "bili-rechat.exe"),
].filter(Boolean);
const rechatBin = rechatCandidates.find((candidate) => fs.existsSync(candidate));
if (!rechatBin) {
  throw new Error(
    "bili-rechat.exe not found. Set BILI_RECHAT_BIN or build ../live-rechat first.",
  );
}
const args = [
  ".",
  `--rechat-bin=${rechatBin}`,
  `--data-folder=${dataFolder}`,
  ...process.argv.slice(2),
];

const child = spawn(electronPath, args, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
child.on("exit", (code) => {
  fs.rmSync(path.join(dataFolder, "tmp"), { recursive: true, force: true });
  process.exit(code ?? 0);
});
