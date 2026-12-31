import fs from "node:fs";
import type {
  LaunchOptions,
  LaunchStatus,
} from "../shared/types";
import type { LoggerLike } from "./logger";
import type { RuntimePaths } from "./paths";
import { CompanionProxy, randomToken } from "./proxy";
import {
  applyRechatOverrides,
  readConfigFile,
  readRechatRuntimeConfig,
  writeFileAtomic,
} from "./rechat-config";
import {
  chooseRechatPort,
  initializeRechatConfig,
  RechatProcess,
} from "./rechat-process";
import {
  DEFAULT_SPEEDTEST_TIMEOUT_MS,
  runSpeedtestWithCache,
  type SpeedtestOutcome,
} from "./speedtest";

export interface LaunchControllerOptions {
  logger: LoggerLike;
  onStatus: (status: LaunchStatus) => void;
  skipSpeedtest?: boolean;
  speedtestTimeoutMs?: number;
}

export interface LaunchResult {
  proxyOrigin: string;
  rechatOrigin: string;
  bootstrapUrl: string;
  proxyPort: number;
  rechatPort: number;
  rechatPid: number | undefined;
  speedtest: SpeedtestOutcome;
}

export class LaunchController {
  private readonly rechat: RechatProcess;
  private proxy: CompanionProxy | undefined;
  private speedAbort: AbortController | undefined;
  private closing = false;

  constructor(private readonly options: LaunchControllerOptions) {
    this.rechat = new RechatProcess(options.logger);
  }

  async start(options: LaunchOptions, paths: RuntimePaths): Promise<LaunchResult> {
    this.closing = false;
    this.speedAbort = new AbortController();
    const { logger, onStatus } = this.options;
    for (const dir of [paths.dataDir, paths.logsDir, paths.cacheDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    onStatus({
      phase: "config",
      text: "正在检查 rechat 配置…",
      detail: paths.rechatConfigPath,
    });
    const configText = await this.ensureConfig(options, paths);
    const runtime = readRechatRuntimeConfig(configText);
    const rechatPort = await chooseRechatPort(runtime.preferredPort);
    const rechatOrigin = `${runtime.https ? "https" : "http"}://127.0.0.1:${rechatPort}`;
    logger.info("rechat runtime config ready", {
      port: rechatPort,
      https: runtime.https,
    });

    onStatus({
      phase: "proxy",
      text: "正在启动本地反向代理…",
    });
    const proxy = new CompanionProxy({
      upstreamPort: rechatPort,
      upstreamHttps: runtime.https,
      bootstrapToken: randomToken(),
      sessionToken: randomToken(),
      signToken: randomToken(),
      logger,
    });
    this.proxy = proxy;
    await proxy.start();
    const signUrl = proxy.signUrl;
    if (this.closing) throw new Error("启动已取消");

    // Choose the Cloudflare edge before rechat starts so every signing
    // request from rechat is relayed through the selected IP.
    onStatus({
      phase: "speedtest",
      text: "正在启动中…",
    });
    const speedtest = await runSpeedtestWithCache({
      cfstPath: paths.cfstPath,
      ipListPath: paths.cfstIpListPath,
      workDir: paths.cacheDir,
      cacheFile: paths.speedtestCache,
      timeoutMs: this.options.speedtestTimeoutMs ?? DEFAULT_SPEEDTEST_TIMEOUT_MS,
      skip: this.options.skipSpeedtest,
      logger,
      signal: this.speedAbort.signal,
    });
    if (this.closing) throw new Error("启动已取消");
    if (speedtest.result) proxy.setPinnedIp(speedtest.result.ip);
    logger.info("speedtest task complete", {
      source: speedtest.source,
      pinned_ip: speedtest.result?.ip ?? "direct",
    });

    onStatus({
      phase: "config",
      text: "正在写入签名服务器配置…",
      detail: options.code ? "已接收直播身份码，将写入 rechat 配置" : "未提供身份码，保留现有配置",
    });
    const updatedConfig = applyRechatOverrides(configText, {
      signUrl,
      code: options.code,
    });
    writeFileAtomic(paths.rechatConfigPath, updatedConfig);
    logger.info("rechat config updated", {
      app_id: "1800837288258",
      sign_route: "local signing relay",
      identity_code_replaced: Boolean(options.code),
      path: paths.rechatConfigPath,
    });

    onStatus({
      phase: "rechat",
      text: "正在启动 bili-rechat…",
      detail: options.rechatBin,
    });
    this.rechat.start({
      exePath: options.rechatBin,
      port: rechatPort,
      stdoutLogPath: paths.rechatStdoutLog,
    });
    const rechatReady = this.rechat.waitForReady(rechatOrigin, 30_000);
    await rechatReady;
    if (this.closing) throw new Error("启动已取消");
    logger.info("startup tasks complete", {
      speedtest_source: speedtest.source,
      pinned_ip: speedtest.result?.ip ?? "direct",
      rechat_pid: this.rechat.pid,
    });
    const result: LaunchResult = {
      proxyOrigin: proxy.origin,
      rechatOrigin,
      bootstrapUrl: proxy.bootstrapUrl,
      proxyPort: proxy.port,
      rechatPort,
      rechatPid: this.rechat.pid,
      speedtest,
    };
    return result;
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.speedAbort?.abort();
    this.speedAbort = undefined;
    await this.rechat.stop();
    const proxy = this.proxy;
    this.proxy = undefined;
    if (proxy) await proxy.close();
  }

  killSync(): void {
    this.speedAbort?.abort();
    this.rechat.killSync();
  }

  private async ensureConfig(
    options: LaunchOptions,
    paths: RuntimePaths,
  ): Promise<string> {
    const { logger, onStatus } = this.options;
    if (!fs.existsSync(paths.rechatConfigPath)) {
      onStatus({
        phase: "config",
        text: "未找到 rechat 配置，正在让 bili-rechat 初始化默认配置…",
        detail: paths.rechatConfigPath,
      });
      logger.info("no rechat config found; letting rechat initialize one", {
        path: paths.rechatConfigPath,
      });
      await initializeRechatConfig({
        exePath: options.rechatBin,
        configPath: paths.rechatConfigPath,
        stdoutLogPath: paths.rechatInitStdoutLog,
        logger,
        signal: this.speedAbort?.signal,
      });
    }
    return readConfigFile(paths.rechatConfigPath);
  }
}
