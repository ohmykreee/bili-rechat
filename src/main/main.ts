import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  screen,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "node:fs";
import path from "node:path";
import type {
  Bounds,
  CompanionSettings,
  LaunchOptions,
  LaunchStatus,
} from "../shared/types";
import { RECHAT_ORIGIN_ARGUMENT_PREFIX } from "../shared/rechat-origin";
import { LaunchOptionError, resolveLaunchOptions } from "./args";
import { LaunchController, type LaunchResult } from "./launcher";
import { Logger } from "./logger";
import {
  computeOverlayChromeState,
  isInOverlayTopBand,
  OVERLAY_EDGE_BAND,
} from "./overlay-state";
import { buildRuntimePaths, type RuntimePaths } from "./paths";
import { loadSettings, saveSettings } from "./settings";
import { DEFAULT_SPEEDTEST_TIMEOUT_MS } from "./speedtest";

const SPLASH_SIZE = { width: 420, height: 200 };
const SPLASH_ERROR_SIZE = { width: 520, height: 340 };
const MAIN_SIZE = { width: 1320, height: 880, minWidth: 940, minHeight: 640 };

interface EarlyState {
  options: LaunchOptions;
  paths: RuntimePaths;
  logger: Logger;
  settings: CompanionSettings;
}

interface LaunchFailure {
  text: string;
  detail?: string;
}

let state: EarlyState | undefined;
let controller: LaunchController | undefined;
let splashWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let overlayPollTimer: NodeJS.Timeout | undefined;
let overlayAutoHide = false;
let overlayChromeVisible = true;
let overlayChromeInteractive = false;
let overlayChromeSentState = "";
let overlayLastHoverAt = -Infinity;
let overlayWaitForEdgeExit = false;
let overlayMoving = false;
let overlayPinned = true;
let launchResult: LaunchResult | undefined;
let lastStatus: LaunchStatus | undefined;
let lastError: LaunchFailure | undefined;
let launching = false;
let quitting = false;
let shutdownComplete = false;
let shutdownPromise: Promise<void> | undefined;
const internallyClosedWindows = new WeakSet<BrowserWindow>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveExeDir(): string {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return path.resolve(process.env.PORTABLE_EXECUTABLE_DIR);
  }
  if (app.isPackaged) return path.dirname(process.execPath);
  return app.getAppPath();
}

function prepareApplication(): EarlyState | undefined {
  try {
    const exeDir = resolveExeDir();
    const options = resolveLaunchOptions(process.argv.slice(1), process.env, exeDir);
    const paths = buildRuntimePaths({
      appRoot: app.getAppPath(),
      resourcesRoot: process.resourcesPath,
      packaged: app.isPackaged,
      options,
    });
    for (const dir of [
      options.dataDir,
      paths.logsDir,
      paths.cacheDir,
      path.join(options.dataDir, "session"),
      path.join(options.dataDir, "crash"),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    app.setPath("userData", options.dataDir);
    app.setPath("sessionData", path.join(options.dataDir, "session"));
    app.setPath("temp", path.join(options.dataDir, "tmp"));
    app.setPath("logs", paths.logsDir);
    app.setPath("crashDumps", path.join(options.dataDir, "crash"));
    process.env.TMP = path.join(options.dataDir, "tmp");
    process.env.TEMP = process.env.TMP;

    const consoleEnabled =
      !app.isPackaged ||
      /^(1|true|yes|on)$/i.test(process.env.BILI_RECHAT_CONSOLE ?? "");
    const logger = new Logger(paths.companionLog, { console: consoleEnabled });
    const settings = loadSettings(paths.settingsPath);
    overlayPinned = settings.overlayPinned ?? true;
    return { options, paths, logger, settings };
  } catch (error) {
    const message =
      error instanceof LaunchOptionError
        ? error.message
        : `准备运行环境失败：${errorMessage(error)}`;
    lastError = { text: "bili-rechat 无法启动", detail: message };
    return undefined;
  }
}

function isFromSplash(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return Boolean(
    splashWindow &&
      !splashWindow.isDestroyed() &&
      event.sender === splashWindow.webContents,
  );
}

function sendToSplash(channel: string, payload: unknown): void {
  const win = splashWindow;
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

function setStatus(status: LaunchStatus): void {
  lastStatus = status;
  lastError = undefined;
  sendToSplash("launch:status", status);
}

function setError(text: string, detail?: string): void {
  lastError = { text, detail };
  lastStatus = undefined;
  resizeSplash(SPLASH_ERROR_SIZE.width, SPLASH_ERROR_SIZE.height);
  sendToSplash("launch:error", lastError);
}

function resizeSplash(width: number, height: number): void {
  const win = splashWindow;
  if (!win || win.isDestroyed()) return;
  win.setResizable(true);
  win.setSize(width, height);
  win.center();
  win.setResizable(false);
}

function createSplashWindow(): void {
  if (!state) return;
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.show();
    splashWindow.focus();
    return;
  }
  const win = new BrowserWindow({
    ...SPLASH_SIZE,
    frame: false,
    roundedCorners: true,
    alwaysOnTop: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    center: true,
    show: false,
    title: "bili-rechat",
    backgroundColor: "#0b1411",
    hasShadow: true,
    icon: state.paths.iconPath,
    webPreferences: {
      preload: state.paths.loadingPreload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  splashWindow = win;
  win.setAlwaysOnTop(true, "floating");
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.once("ready-to-show", () => {
    if (!win.isDestroyed() && !quitting) win.show();
  });
  win.on("closed", () => {
    if (splashWindow === win) splashWindow = null;
    if (!quitting && !mainWindow && !internallyClosedWindows.has(win)) app.quit();
  });
  void win.loadFile(state.paths.loadingHtml).catch((error: unknown) => {
    state?.logger.error("failed to load loading window", { error: errorMessage(error) });
  });
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function destroyWindowInternally(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return;
  internallyClosedWindows.add(win);
  win.destroy();
}

function openExternalIfWeb(url: string): void {
  try {
    const target = new URL(url);
    if (target.protocol === "https:" || target.protocol === "http:") {
      void shell.openExternal(target.toString());
    }
  } catch {
    // Ignore malformed URLs.
  }
}

function overlayPath(url: string, proxyOrigin: string): boolean {
  try {
    const target = new URL(url);
    return (
      target.origin === proxyOrigin &&
      (target.pathname === "/overlay" || target.pathname.startsWith("/overlay/"))
    );
  } catch {
    return false;
  }
}

function configureMainWindow(win: BrowserWindow, result: LaunchResult): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (overlayPath(url, result.proxyOrigin)) {
      openOverlayWindow(result);
      return { action: "deny" };
    }
    openExternalIfWeb(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (safeOrigin(url) === result.proxyOrigin) return;
    event.preventDefault();
    openExternalIfWeb(url);
  });
  win.webContents.on("will-redirect", (event, url) => {
    if (safeOrigin(url) === result.proxyOrigin) return;
    event.preventDefault();
  });
  win.webContents.on("before-input-event", (event, input) => {
    const key = input.key.toLowerCase();
    const blocked =
      key === "f12" ||
      ((input.control || input.meta) && input.shift && (key === "i" || key === "j" || key === "c"));
    if (blocked) event.preventDefault();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    state?.logger.error("renderer process gone", {
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
}

function saveSettingsNow(): void {
  if (!state) return;
  saveSettings(state.paths.settingsPath, state.settings);
}

function boundsAreVisible(bounds: Bounds, minVisibleWidth = 80, minVisibleHeight = 60): boolean {
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    const overlapWidth =
      Math.min(area.x + area.width, bounds.x + bounds.width) - Math.max(area.x, bounds.x);
    const overlapHeight =
      Math.min(area.y + area.height, bounds.y + bounds.height) - Math.max(area.y, bounds.y);
    return overlapWidth >= minVisibleWidth && overlapHeight >= minVisibleHeight;
  });
}

function sanitizeMainBounds(bounds: Bounds | undefined): Bounds | undefined {
  if (!bounds) return undefined;
  const width = Math.max(MAIN_SIZE.minWidth, Math.min(6000, bounds.width));
  const height = Math.max(MAIN_SIZE.minHeight, Math.min(4000, bounds.height));
  const candidate: Bounds = { x: bounds.x, y: bounds.y, width, height };
  return boundsAreVisible(candidate) ? candidate : undefined;
}

function defaultOverlayBounds(): Bounds {
  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  const width = Math.min(560, Math.max(380, Math.round(area.width * 0.36)));
  const height = Math.min(840, Math.max(440, Math.round(area.height * 0.8)));
  return {
    x: area.x + area.width - width - 24,
    y: area.y + Math.max(24, Math.round((area.height - height) / 2) - 28),
    width,
    height,
  };
}

function sanitizeOverlayBounds(bounds: Bounds | undefined): Bounds {
  if (!bounds) return defaultOverlayBounds();
  const width = Math.max(300, Math.min(3000, bounds.width));
  const height = Math.max(220, Math.min(2400, bounds.height));
  const candidate: Bounds = { x: bounds.x, y: bounds.y, width, height };
  return boundsAreVisible(candidate, 40, 40) ? candidate : defaultOverlayBounds();
}

function scheduleBoundsSave(win: BrowserWindow, kind: "main" | "overlay"): void {
  if (kind === "main") {
    clearTimeout(mainBoundsTimer);
    mainBoundsTimer = setTimeout(() => {
      if (!state || win.isDestroyed()) return;
      state.settings.mainBounds = win.getNormalBounds();
      saveSettingsNow();
    }, 350);
  } else {
    clearTimeout(overlayBoundsTimer);
    overlayBoundsTimer = setTimeout(() => {
      if (!state || win.isDestroyed()) return;
      state.settings.overlayBounds = win.getBounds();
      state.settings.overlayPinned = overlayPinned;
      saveSettingsNow();
    }, 350);
  }
}

let mainBoundsTimer: NodeJS.Timeout | undefined;
let overlayBoundsTimer: NodeJS.Timeout | undefined;

async function openMainWindow(result: LaunchResult): Promise<void> {
  if (!state) throw new Error("应用尚未初始化");
  const saved = sanitizeMainBounds(state.settings.mainBounds);
  const options = {
    width: saved?.width ?? MAIN_SIZE.width,
    height: saved?.height ?? MAIN_SIZE.height,
    minWidth: MAIN_SIZE.minWidth,
    minHeight: MAIN_SIZE.minHeight,
    ...(saved ? { x: saved.x, y: saved.y } : { center: true }),
    show: false,
    title: "bili-rechat",
    backgroundColor: "#ffffff",
    autoHideMenuBar: true,
    icon: state.paths.iconPath,
    webPreferences: {
      preload: state.paths.rechatPreload,
      additionalArguments: [
        `${RECHAT_ORIGIN_ARGUMENT_PREFIX}${result.rechatOrigin}`,
      ],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: "companion",
      spellcheck: false,
    },
  };
  const win = new BrowserWindow(options);
  mainWindow = win;
  win.setMenuBarVisibility(false);
  configureMainWindow(win, result);
  win.on("move", () => scheduleBoundsSave(win, "main"));
  win.on("resize", () => scheduleBoundsSave(win, "main"));
  win.on("close", () => {
    if (state && !win.isDestroyed()) {
      state.settings.mainBounds = win.getNormalBounds();
      saveSettingsNow();
    }
  });
  win.on("closed", () => {
    clearTimeout(mainBoundsTimer);
    if (mainWindow === win) mainWindow = null;
    if (!internallyClosedWindows.has(win)) {
      // Closing the console window takes the overlay down immediately, even
      // if a later quit step is delayed by an unsaved-changes confirmation.
      stopOverlayChrome();
      const overlay = overlayWindow;
      overlayWindow = null;
      if (overlay) destroyWindowInternally(overlay);
      if (!quitting) app.quit();
    }
  });
  try {
    await win.loadURL(result.bootstrapUrl);
  } catch (error) {
    destroyWindowInternally(win);
    if (mainWindow === win) mainWindow = null;
    throw new Error(`无法打开 rechat 控制台：${errorMessage(error)}`);
  }
  if (quitting || win.isDestroyed()) return;
  win.show();
  win.focus();
}

function stopOverlayChrome(): void {
  if (overlayPollTimer) {
    clearInterval(overlayPollTimer);
    overlayPollTimer = undefined;
  }
  overlayMoving = false;
  overlayWaitForEdgeExit = false;
  overlayLastHoverAt = -Infinity;
}

function pushOverlayChromeState(force = false): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const chromeState = {
    autoHide: overlayAutoHide,
    visible: overlayChromeVisible,
    interactive: overlayChromeInteractive,
  };
  const key = JSON.stringify(chromeState);
  if (!force && key === overlayChromeSentState) return;
  overlayChromeSentState = key;
  win.webContents.send("overlay:chrome-state", chromeState);
}

function applyOverlayChromeState(visible: boolean, interactive: boolean): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed()) return;
  if (visible === overlayChromeVisible && interactive === overlayChromeInteractive) {
    return;
  }
  overlayChromeVisible = visible;
  if (interactive !== overlayChromeInteractive) {
    overlayChromeInteractive = interactive;
    win.setIgnoreMouseEvents(!interactive);
  }
  pushOverlayChromeState();
}

function updateOverlayChromeFromCursor(): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed() || !win.isVisible() || overlayMoving) return;
  const now = performance.now();
  const next = computeOverlayChromeState({
    autoHide: overlayAutoHide,
    visible: overlayChromeVisible,
    msSinceHover: now - overlayLastHoverAt,
    bounds: win.getBounds(),
    cursor: screen.getCursorScreenPoint(),
  });
  if (overlayWaitForEdgeExit && next.interactive) return;
  overlayWaitForEdgeExit = false;
  if (next.interactive) overlayLastHoverAt = now;
  applyOverlayChromeState(next.visible, next.interactive);
}

function startOverlayPolling(): void {
  if (overlayPollTimer) clearInterval(overlayPollTimer);
  overlayPollTimer = setInterval(updateOverlayChromeFromCursor, 20);
}

function setOverlayChromeAutoHide(autoHide: boolean): void {
  const win = overlayWindow;
  if (!win || win.isDestroyed()) return;
  overlayAutoHide = autoHide;
  // The top of the hide button overlaps the reveal band. Don't let the
  // same click immediately reveal the bar again.
  overlayWaitForEdgeExit =
    autoHide && isInOverlayTopBand(win.getBounds(), screen.getCursorScreenPoint(), OVERLAY_EDGE_BAND);
  if (autoHide) {
    applyOverlayChromeState(false, false);
  } else {
    updateOverlayChromeFromCursor();
  }
  pushOverlayChromeState();
}

function openOverlayWindow(result: LaunchResult): void {
  if (!state || !mainWindow || mainWindow.isDestroyed()) return;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.show();
    overlayWindow.focus();
    return;
  }
  stopOverlayChrome();
  overlayAutoHide = false;
  overlayChromeVisible = true;
  overlayChromeInteractive = false;
  overlayChromeSentState = "";
  const bounds = sanitizeOverlayBounds(state.settings.overlayBounds);
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 300,
    minHeight: 220,
    transparent: true,
    frame: false,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    show: false,
    title: "弹幕层",
    icon: state.paths.iconPath,
    webPreferences: {
      preload: state.paths.overlayPreload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: "companion",
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  overlayWindow = win;
  if (process.platform === "win32") {
    // Keep mouse routing stable throughout Windows' native move/resize loop,
    // even when the cursor gets ahead of the window or the drag is cancelled.
    const WM_ENTERSIZEMOVE = 0x0231;
    const WM_EXITSIZEMOVE = 0x0232;
    win.hookWindowMessage(WM_ENTERSIZEMOVE, () => {
      overlayMoving = true;
    });
    win.hookWindowMessage(WM_EXITSIZEMOVE, () => {
      overlayMoving = false;
      updateOverlayChromeFromCursor();
    });

    // Give the overlay its own taskbar entry instead of grouping it behind the
    // console window.
    win.setAppDetails({
      appId: "net.kre3.bili-rechat.overlay",
      appIconPath: state.paths.iconPath,
      appIconIndex: 0,
    });
  }
  win.setMenuBarVisibility(false);
  win.setAlwaysOnTop(overlayPinned, "floating");
  win.setIgnoreMouseEvents(true);
  win.on("page-title-updated", (event) => {
    event.preventDefault();
    if (!win.isDestroyed()) win.setTitle("弹幕层");
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (safeOrigin(url) === result.proxyOrigin) return;
    event.preventDefault();
    openExternalIfWeb(url);
  });
  win.on("move", () => scheduleBoundsSave(win, "overlay"));
  win.on("resize", () => scheduleBoundsSave(win, "overlay"));
  win.on("close", () => {
    if (state && !win.isDestroyed()) {
      state.settings.overlayBounds = win.getBounds();
      state.settings.overlayPinned = overlayPinned;
      saveSettingsNow();
    }
  });
  win.on("closed", () => {
    clearTimeout(overlayBoundsTimer);
    stopOverlayChrome();
    overlayChromeSentState = "";
    if (overlayWindow === win) overlayWindow = null;
  });
  win.once("ready-to-show", () => {
    if (win.isDestroyed() || quitting) return;
    win.show();
    startOverlayPolling();
    updateOverlayChromeFromCursor();
    pushOverlayChromeState(true);
  });
  void win
    .loadURL(`${result.proxyOrigin}/overlay`)
    .catch((error: unknown) => {
      state?.logger.error("failed to load overlay window", { error: errorMessage(error) });
      destroyWindowInternally(win);
    });
  state.logger.info("overlay window created");
}

function registerIpcHandlers(): void {
  ipcMain.handle("launch:get-state", (event) => {
    if (!isFromSplash(event)) return {};
    return { status: lastStatus, error: lastError };
  });
  ipcMain.on("launch:retry", (event) => {
    if (!isFromSplash(event)) return;
    void beginLaunch();
  });
  ipcMain.on("launch:open-logs", (event) => {
    if (!isFromSplash(event) || !state) return;
    void shell.openPath(state.paths.logsDir);
  });
  ipcMain.on("launch:quit", (event) => {
    if (!isFromSplash(event)) return;
    app.quit();
  });

  ipcMain.handle("overlay:get-chrome-state", (event) => {
    const win = overlayWindow;
    if (!win || event.sender !== win.webContents) {
      return { autoHide: false, visible: false, interactive: false };
    }
    return {
      autoHide: overlayAutoHide,
      visible: overlayChromeVisible,
      interactive: overlayChromeInteractive,
    };
  });
  ipcMain.on("overlay:set-auto-hide", (event, autoHide: unknown) => {
    const win = overlayWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    setOverlayChromeAutoHide(Boolean(autoHide));
  });
  ipcMain.on("overlay:close", (event) => {
    const win = overlayWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    win.close();
  });
  ipcMain.handle("overlay:get-pin", (event) => {
    const win = overlayWindow;
    if (!win || event.sender !== win.webContents) return false;
    return overlayPinned;
  });
  ipcMain.handle("overlay:toggle-pin", (event) => {
    const win = overlayWindow;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
    overlayPinned = !overlayPinned;
    win.setAlwaysOnTop(overlayPinned, "floating");
    if (state) {
      state.settings.overlayPinned = overlayPinned;
      saveSettingsNow();
    }
    win.webContents.send("overlay:pin-changed", overlayPinned);
    return overlayPinned;
  });
}

function isTruthyEnv(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? "");
}

function readSpeedtestTimeout(): number {
  const raw = Number(process.env.BILI_RECHAT_SPEEDTEST_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 5000 && raw <= 180_000) return Math.round(raw);
  return DEFAULT_SPEEDTEST_TIMEOUT_MS;
}

async function beginLaunch(): Promise<void> {
  if (launching || quitting || !state || !controller) return;
  launching = true;
  lastError = undefined;
  try {
    createSplashWindow();
    resizeSplash(SPLASH_SIZE.width, SPLASH_SIZE.height);
    setStatus({ phase: "config", text: "正在准备启动…" });
    if (launchResult) {
      launchResult = undefined;
      await controller.stop();
    }
    if (overlayWindow) destroyWindowInternally(overlayWindow);
    overlayWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const oldMain = mainWindow;
      mainWindow = null;
      destroyWindowInternally(oldMain);
    }
    const result = await controller.start(state.options, state.paths);
    if (quitting) return;
    setStatus({ phase: "window", text: "正在打开 rechat 控制台…" });
    await openMainWindow(result);
    if (quitting) return;
    launchResult = result;
    state.logger.info("console window ready", {
      proxy_port: result.proxyPort,
      rechat_port: result.rechatPort,
      speedtest_source: result.speedtest.source,
    });
    if (splashWindow && !splashWindow.isDestroyed()) {
      const splash = splashWindow;
      splashWindow = null;
      destroyWindowInternally(splash);
    }
  } catch (error) {
    if (quitting) return;
    const detail = errorMessage(error);
    state.logger.error("startup failed", { error: detail });
    try {
      await controller.stop();
    } catch (stopError) {
      state.logger.warn("cleanup after startup failure failed", {
        error: errorMessage(stopError),
      });
    }
    launchResult = undefined;
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
    } else {
      createSplashWindow();
    }
    setError("启动失败", detail);
  } finally {
    launching = false;
  }
}

function focusExistingWindow(): void {
  const win =
    (mainWindow && !mainWindow.isDestroyed() && mainWindow) ||
    (splashWindow && !splashWindow.isDestroyed() && splashWindow) ||
    undefined;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  quitting = true;
  stopOverlayChrome();
  shutdownPromise = (async () => {
    for (const win of [overlayWindow, mainWindow, splashWindow]) {
      destroyWindowInternally(win);
    }
    overlayWindow = null;
    mainWindow = null;
    splashWindow = null;
    saveSettingsNow();
    if (controller) {
      const finished = await Promise.race([
        controller
          .stop()
          .then(() => true)
          .catch((error: unknown) => {
            state?.logger.warn("shutdown stop failed", { error: errorMessage(error) });
            return true;
          }),
        delay(6000).then(() => false),
      ]);
      if (!finished) {
        state?.logger.warn("shutdown timed out; forcing rechat termination");
        controller.killSync();
      }
    }
    state?.logger.info("shutdown complete");
  })();
  return shutdownPromise;
}

function setupApplication(early: EarlyState): void {
  state = early;
  overlayPinned = early.settings.overlayPinned ?? true;
  controller = new LaunchController({
    logger: early.logger,
    skipSpeedtest: isTruthyEnv(process.env.BILI_RECHAT_SKIP_SPEEDTEST),
    speedtestTimeoutMs: readSpeedtestTimeout(),
    onStatus: (status) => {
      lastStatus = status;
      sendToSplash("launch:status", status);
    },
  });
  registerIpcHandlers();

  process.on("exit", () => controller?.killSync());
  process.on("uncaughtException", (error) => {
    early.logger.error("uncaught exception", { error: errorMessage(error) });
  });
  process.on("unhandledRejection", (reason) => {
    early.logger.error("unhandled rejection", { error: errorMessage(reason) });
  });

  app.on("second-instance", () => {
    early.logger.info("second instance launched; focusing existing window");
    focusExistingWindow();
  });
  app.on("before-quit", (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (quitting) return;
    void shutdown().then(() => {
      shutdownComplete = true;
      app.quit();
    });
  });
  app.on("window-all-closed", () => {
    app.quit();
  });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });

  app
    .whenReady()
    .then(() => {
      app.setAppUserModelId("net.kre3.bili-rechat.companion");
      Menu.setApplicationMenu(null);
      early.logger.info("application starting", {
        version: app.getVersion(),
        packaged: app.isPackaged,
        data_dir: early.paths.dataDir,
        rechat_bin: early.options.rechatBin,
        identity_code_from_launch: Boolean(early.options.code),
      });
      createSplashWindow();
      void beginLaunch();
    })
    .catch((error: unknown) => {
      dialog.showErrorBox("bili-rechat 无法启动", errorMessage(error));
      app.quit();
    });
}

const early = prepareApplication();
if (!early) {
  app
    .whenReady()
    .then(() => {
      dialog.showErrorBox(
        lastError?.text ?? "bili-rechat 无法启动",
        lastError?.detail ?? "请检查启动参数和程序目录。",
      );
      app.quit();
    })
    .catch(() => app.quit());
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  setupApplication(early);
}
