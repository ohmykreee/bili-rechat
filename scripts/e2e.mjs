import { _electron as electron } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseExe = path.join(root, "release", "win-unpacked", "start.exe");
const tempRoot = path.join(root, ".tmp-e2e");
const dataDir = path.join(tempRoot, "e2e-data");
const rechatDir = path.join(tempRoot, "e2e-rechat");
const rechatBin = path.join(rechatDir, "bili-rechat.exe");
const rechatConfigPath = path.join(rechatDir, "config.toml");
const CODE = "E2E-TEST-CODE";

function fail(message) {
  throw new Error(message);
}

function findRechat() {
  const candidates = [
    process.env.BILI_RECHAT_BIN,
    path.resolve(root, "..", "live-rechat", "dist", "bili-rechat.exe"),
    path.join(root, "release", "win-unpacked", "bili-rechat.exe"),
    path.join(root, "vendor", "rechat", "bili-rechat.exe"),
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    fail(
      "bili-rechat.exe not found. Set BILI_RECHAT_BIN or place it next to start.exe.",
    );
  }
  return found;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(find, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await find();
    if (value) return value;
    await sleep(200);
  }
  fail(`timed out waiting for ${description}`);
}

if (!fs.existsSync(releaseExe)) {
  fail("release/win-unpacked/start.exe not found. Run pnpm package first.");
}
const rechatSource = findRechat();
if (path.resolve(path.dirname(rechatSource)).toLowerCase() === rechatDir.toLowerCase()) {
  fail("BILI_RECHAT_BIN must not point at the e2e staging directory");
}
fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(rechatDir, { recursive: true, force: true });
fs.mkdirSync(rechatDir, { recursive: true });
fs.copyFileSync(rechatSource, rechatBin);
fs.copyFileSync(
  path.join(root, "tests", "fixtures", "rechat-config.toml"),
  rechatConfigPath,
);

const app = await electron.launch({
  executablePath: releaseExe,
  args: [
    `--rechat-bin=${rechatBin}`,
    `--data-folder=${dataDir}`,
    `code=${CODE}`,
  ],
  env: {
    ...process.env,
    BILI_RECHAT_SKIP_SPEEDTEST: "1",
    BILI_RECHAT_CONSOLE: "1",
  },
  timeout: 60_000,
});

let rechatPid;
let signToken;
let appClosed = false;
try {
  const main = await waitFor(
    () =>
      app
        .windows()
        .find((page) => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url())),
    60_000,
    "the rechat console window",
  );
  await main.waitForLoadState("domcontentloaded");
  const origin = new URL(main.url()).origin;
  const bootstrapDenied = await fetch(`${origin}/api/state`);
  if (bootstrapDenied.status !== 404) {
    fail(`proxy without a session cookie returned ${bootstrapDenied.status}, expected 404`);
  }
  const overlayDenied = await fetch(`${origin}/overlay`);
  if (overlayDenied.status !== 404) {
    fail(`overlay page without a session cookie returned ${overlayDenied.status}`);
  }
  const headerButtons = main.locator("header button");
  if ((await headerButtons.count()) < 2) fail("console header buttons not found");
  await headerButtons.first().click();
  const overlay = await waitFor(
    () =>
      app
        .windows()
        .find((page) => {
          if (page === main) return false;
          try {
            const url = new URL(page.url());
            return url.origin === origin && url.pathname === "/overlay";
          } catch {
            return false;
          }
        }),
    15_000,
    "the transparent overlay window",
  );
  await overlay.waitForLoadState("domcontentloaded");
  await overlay.waitForFunction(
    () =>
      Boolean(document.querySelector("#app .lr-overlay")) &&
      document.getElementById("brx-titlebar")?.getAttribute("aria-hidden") === "false",
  );
  await sleep(700);

  const config = parse(
    fs.readFileSync(rechatConfigPath, "utf8"),
  );
  const bilibili = config.sources.bilibili;
  const signUrl = String(bilibili.sign_url);
  if (bilibili.app_id !== "1800837288258") fail("built-in app_id was not written");
  if (bilibili.identity_code !== CODE) fail("launch code was not written to config");
  if (bilibili.enabled !== true) fail("bilibili source was not enabled by launch code");
  if (!signUrl.startsWith(`http://127.0.0.1:${new URL(origin).port}/__sign/`)) {
    fail("sign_url does not point at the local proxy");
  }
  if (!signUrl.endsWith("/sign/bopen")) fail("unexpected sign relay path");
  signToken = signUrl.split("/__sign/")[1]?.split("/")[0] ?? "";
  if (signToken.length < 20) fail("sign relay token is too short");
  if (fs.existsSync(path.join(dataDir, "rechat"))) {
    fail("rechat files were written inside electron_data");
  }
  if (!fs.existsSync(path.join(rechatDir, "data"))) {
    fail("rechat data directory was not created next to the rechat executable");
  }
  if (!fs.existsSync(path.join(rechatDir, "logs"))) {
    fail("rechat log directory was not created next to the rechat executable");
  }

  const companionLog = fs.readFileSync(
    path.join(dataDir, "logs", "companion.log"),
    "utf8",
  );
  const overlayCreated = companionLog.includes("overlay window created");
  if (!overlayCreated) fail("application log does not report the overlay window");
  if (companionLog.includes(CODE)) fail("identity code leaked into the application log");
  if (companionLog.includes(signToken)) fail("sign token leaked into the application log");
  const pidMatch = /rechat process started pid=(\d+)/.exec(companionLog);
  rechatPid = pidMatch ? Number(pidMatch[1]) : undefined;
  if (!rechatPid || !isAlive(rechatPid)) fail("rechat child process is not running");
  const rechatStdout = fs.readFileSync(
    path.join(dataDir, "logs", "rechat.stdout.log"),
    "utf8",
  );
  if (!rechatStdout.includes("http server listening")) {
    fail("rechat stdout log does not contain its listen line");
  }

  const windowInfo = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => ({
      title: win.getTitle(),
      url: win.webContents.getURL(),
      alwaysOnTop: win.isAlwaysOnTop(),
      visible: win.isVisible(),
      bounds: win.getBounds(),
    })),
  );
  const overlayInfo = windowInfo.find((win) =>
    win.title === "弹幕层",
  );
  if (!overlayInfo?.alwaysOnTop) fail("overlay window is not pinned on top");
  if (windowInfo.length !== 2) fail(`expected 2 windows, got ${windowInfo.length}`);

  const titlebarOpacity = await overlay
    .locator("#brx-titlebar")
    .evaluate((element) => getComputedStyle(element).opacity);
  if (titlebarOpacity !== "1") fail("overlay titlebar is not visible by default");
  if ((await overlay.locator("#brx-hide").getAttribute("title")) !== "隐藏标题栏") {
    fail("overlay hide button is missing");
  }
  const regions = await overlay.evaluate(() => {
    const region = (selector) =>
      getComputedStyle(document.querySelector(selector)).getPropertyValue("-webkit-app-region");
    return [region("#brx-titlebar"), region("#brx-titlebar .brx-actions")];
  });
  if (regions[0] !== "drag" || regions[1] !== "no-drag") {
    fail(`unexpected native titlebar drag regions: ${regions}`);
  }

  // Drive the main-process hit test without moving the user's desktop cursor.
  const hoverAt = (offsetY) => app.evaluate(({ screen }, point) => {
    screen.getCursorScreenPoint = () => point;
  }, { x: overlayInfo.bounds.x + 100, y: overlayInfo.bounds.y + offsetY });
  await hoverAt(9);
  await overlay.evaluate(() => document.getElementById("brx-hide")?.click());
  await overlay.waitForFunction(
    () => document.getElementById("brx-titlebar")?.getAttribute("aria-hidden") === "true",
    null,
    { timeout: 3_000 },
  );
  await overlay.waitForFunction(
    () => getComputedStyle(document.getElementById("brx-titlebar")).opacity === "0",
    null,
    { timeout: 3_000 },
  );
  const hiddenChromeClass = await overlay.locator("#brx-titlebar").getAttribute("class");
  if (!hiddenChromeClass?.includes("brx-auto-hide")) {
    fail("overlay hide button did not switch to auto-hide mode");
  }
  if (await overlay.locator("#brx-titlebar").evaluate((bar) => bar.getBoundingClientRect().top !== 0)) {
    fail("hidden titlebar moved out of its hover band");
  }
  await hoverAt(80);
  await sleep(100);
  await hoverAt(5);
  const waitForBar = (interactive) => overlay.waitForFunction((expected) => {
    const bar = document.getElementById("brx-titlebar");
    return bar.classList.contains("brx-visible") &&
      bar.classList.contains("brx-interactive") === expected;
  }, interactive, { timeout: 3_000 });
  await waitForBar(true);
  await hoverAt(-2);
  await waitForBar(false);
  await hoverAt(21);
  await waitForBar(true);
  await hoverAt(80);
  await overlay.waitForFunction(
    () => document.getElementById("brx-titlebar")?.getAttribute("aria-hidden") === "true",
    null,
    { timeout: 3_000 },
  );
  await hoverAt(5);
  await waitForBar(true);
  await overlay.evaluate(() => document.getElementById("brx-hide")?.click());
  await overlay.waitForFunction(
    () => document.getElementById("brx-hide")?.getAttribute("aria-pressed") === "false",
    null,
    { timeout: 3_000 },
  );

  const alpha = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => {
      try {
        return new URL(candidate.webContents.getURL()).pathname === "/overlay";
      } catch {
        return false;
      }
    });
    if (!win) return null;
    const image = await win.capturePage();
    const bitmap = image.toBitmap();
    let zeroAlpha = 0;
    let partialAlpha = 0;
    for (let index = 3; index < bitmap.length; index += 4) {
      const value = bitmap[index];
      if (value === 0) zeroAlpha += 1;
      else if (value !== undefined && value < 255) partialAlpha += 1;
    }
    return { zeroAlpha, partialAlpha, totalPixels: bitmap.length / 4 };
  });
  if (
    !alpha ||
    alpha.zeroAlpha + alpha.partialAlpha < alpha.totalPixels * 0.5
  ) {
    fail("overlay window background is not transparent");
  }
  console.log(`console: ${origin}`);
  console.log(
    `overlay: transparent window (${alpha.zeroAlpha + alpha.partialAlpha}/${alpha.totalPixels} transparent pixels)`,
  );
  console.log(`rechat pid: ${rechatPid}`);

  const closedPromise = app
    .waitForEvent("close")
    .then(() => {
      appClosed = true;
    })
    .catch(() => {});
  const requestedClose = await app.evaluate(({ BrowserWindow }) => {
    const consoleWindow = BrowserWindow.getAllWindows().find(
      (candidate) => candidate.getTitle() === "ReChat",
    );
    if (!consoleWindow) return false;
    consoleWindow.close();
    return true;
  });
  if (!requestedClose) fail("console window was not available for close test");
  await Promise.race([closedPromise, sleep(10_000)]);
  if (!appClosed) fail("application did not exit after closing the console window");
  console.log("console window closed; overlay closed and application exited");
} catch (error) {
  console.error("e2e failed:", error instanceof Error ? error.stack : error);
  for (const file of ["companion.log", "rechat.stdout.log"]) {
    const target = path.join(dataDir, "logs", file);
    if (fs.existsSync(target)) {
      console.error(`\n--- ${file} (tail) ---`);
      console.error(fs.readFileSync(target, "utf8").split("\n").slice(-30).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await Promise.race([app.waitForEvent("close").catch(() => {}), sleep(10_000)]);
  try {
    app.process().kill();
  } catch {
    // Already closed.
  }
}

if (rechatPid) {
  const stopped = await waitFor(() => !isAlive(rechatPid), 8_000, "rechat to exit").catch(
    () => false,
  );
  if (!stopped) {
    console.error(`e2e failed: rechat pid ${rechatPid} is still running after quit`);
    process.exitCode = 1;
  } else {
    console.log("rechat process stopped when the application exited");
  }
}
console.log(`e2e data: ${dataDir}`);
if (!process.exitCode) console.log("e2e passed");
