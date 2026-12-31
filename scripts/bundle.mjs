import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outdir = path.join(root, "dist");
fs.rmSync(outdir, { recursive: true, force: true });

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: false,
  logLevel: "info",
};

await build({
  ...common,
  entryPoints: [path.join(root, "src/main/main.ts")],
  outfile: path.join(outdir, "main/main.js"),
});

await build({
  ...common,
  entryPoints: [
    path.join(root, "src/preload/loading.ts"),
    path.join(root, "src/preload/rechat.ts"),
    path.join(root, "src/preload/overlay.ts"),
  ],
  outdir: path.join(outdir, "preload"),
});

fs.cpSync(path.join(root, "src/renderer"), path.join(outdir, "renderer"), {
  recursive: true,
});

console.log("bundle complete");
