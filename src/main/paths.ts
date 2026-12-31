import path from "node:path";
import type { LaunchOptions } from "../shared/types";

export interface RuntimePaths {
  appRoot: string;
  exeDir: string;
  dataDir: string;
  logsDir: string;
  companionLog: string;
  rechatStdoutLog: string;
  rechatInitStdoutLog: string;
  settingsPath: string;
  rechatConfigPath: string;
  cacheDir: string;
  speedtestCache: string;
  cfstPath: string;
  cfstIpListPath: string;
  loadingHtml: string;
  loadingPreload: string;
  rechatPreload: string;
  overlayPreload: string;
  iconPath: string;
}

export interface RuntimePathInput {
  appRoot: string;
  resourcesRoot: string;
  packaged: boolean;
  options: LaunchOptions;
}

export function buildRuntimePaths(input: RuntimePathInput): RuntimePaths {
  const { appRoot, resourcesRoot, packaged, options } = input;
  const dataDir = options.dataDir;
  const logsDir = path.join(dataDir, "logs");
  const cacheDir = path.join(dataDir, "cache");
  const cfstDir = packaged
    ? path.join(resourcesRoot, "cfst")
    : path.join(appRoot, "vendor", "cfst");
  const rechatDirOfBinary = path.dirname(options.rechatBin);

  return {
    appRoot,
    exeDir: options.exeDir,
    dataDir,
    logsDir,
    companionLog: path.join(logsDir, "companion.log"),
    rechatStdoutLog: path.join(logsDir, "rechat.stdout.log"),
    rechatInitStdoutLog: path.join(logsDir, "rechat-init.stdout.log"),
    settingsPath: path.join(dataDir, "settings.json"),
    // Rechat keeps its own configuration next to its executable. Its data
    // directory, database and logs follow rechat's own configuration and
    // defaults; the desktop app never redirects them into electron_data.
    rechatConfigPath: path.join(rechatDirOfBinary, "config.toml"),
    cacheDir,
    speedtestCache: path.join(cacheDir, "speedtest.json"),
    cfstPath: path.join(cfstDir, "cfst.exe"),
    cfstIpListPath: path.join(cfstDir, "ip.txt"),
    loadingHtml: path.join(appRoot, "dist", "renderer", "loading.html"),
    loadingPreload: path.join(appRoot, "dist", "preload", "loading.js"),
    rechatPreload: path.join(appRoot, "dist", "preload", "rechat.js"),
    overlayPreload: path.join(appRoot, "dist", "preload", "overlay.js"),
    iconPath: packaged
      ? path.join(resourcesRoot, "icon.ico")
      : path.join(appRoot, "build", "icon.ico"),
  };
}
