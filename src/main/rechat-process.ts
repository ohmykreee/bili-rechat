import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type { LoggerLike } from "./logger";
import { hasUsableBilibiliConfig, RechatConfigError } from "./rechat-config";

export interface RechatStartSpec {
  exePath: string;
  port: number;
  stdoutLogPath: string;
  env?: NodeJS.ProcessEnv;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export async function isPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function getFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host, port: 0, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("无法分配本地端口"));
      });
    });
  });
}

export async function chooseRechatPort(preferred: number): Promise<number> {
  if (Number.isInteger(preferred) && preferred > 0 && preferred <= 65535) {
    if (await isPortFree(preferred)) return preferred;
  }
  return getFreePort();
}

/**
 * Rechat's own LIVE_RECHAT_* environment overrides can change its bind address,
 * TLS mode, or file locations behind the companion's back. The companion passes
 * explicit command-line flags for every path and network setting it owns, so
 * inherited values are removed from the child environment.
 */
export function buildRechatEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.toUpperCase().startsWith("LIVE_RECHAT_")) env[key] = value;
  }
  return env;
}

function probeHealth(origin: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const target = new URL("/api/health", origin);
      const onResponse = (response: http.IncomingMessage): void => {
        response.resume();
        finish(response.statusCode === 200 || response.statusCode === 204);
      };
      const request =
        target.protocol === "https:"
          ? https.request(target, { rejectUnauthorized: false }, onResponse)
          : http.request(target, onResponse);
      request.setTimeout(timeoutMs, () => {
        request.destroy();
        finish(false);
      });
      request.on("error", () => finish(false));
      request.end();
    } catch {
      finish(false);
    }
  });
}

function forceKillTreeSync(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

export class RechatProcess {
  private child: ChildProcess | undefined;
  private stdoutStream: fs.WriteStream | undefined;
  private lastLines: string[] = [];
  private lineBuffer = "";
  private exited = true;
  private exitPromise: Promise<void> = Promise.resolve();
  private resolveExit: (() => void) | undefined;
  private spawnError: Error | undefined;
  private exitDescription = "";
  private stdoutLogPath = "";

  constructor(private readonly logger: LoggerLike) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isRunning(): boolean {
    return Boolean(this.child) && !this.exited;
  }

  tailLines(count = 8): string[] {
    return this.lastLines.slice(-count);
  }

  start(spec: RechatStartSpec): void {
    if (this.child) throw new Error("rechat process already started");
    this.lastLines = [];
    this.lineBuffer = "";
    this.spawnError = undefined;
    this.exitDescription = "";
    this.exited = false;
    this.stdoutLogPath = spec.stdoutLogPath;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });

    fs.mkdirSync(path.dirname(spec.stdoutLogPath), { recursive: true });
    this.stdoutStream = fs.createWriteStream(spec.stdoutLogPath, { flags: "w" });
    this.stdoutStream.write(
      `--- bili-rechat stdio ${new Date().toISOString()} ---\n`,
    );

    // Only the loopback bind address and port are overridden. Rechat keeps
    // its own config.toml, data directory and logs next to its executable.
    const args = ["--host", "127.0.0.1", "--port", String(spec.port)];
    const env = spec.env ?? buildRechatEnv();
    const child = spawn(spec.exePath, args, {
      cwd: path.dirname(spec.exePath),
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;

    const attach = (stream: NodeJS.ReadableStream, label: string): void => {
      stream.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        this.stdoutStream?.write(text);
        this.consumeLines(label, text);
      });
      stream.on("error", () => {});
    };
    if (child.stdout) attach(child.stdout, "stdout");
    if (child.stderr) attach(child.stderr, "stderr");

    child.once("error", (error) => {
      this.spawnError = error;
      this.exited = true;
      this.exitDescription = `spawn failed: ${error.message}`;
      this.resolveExit?.();
    });
    child.once("exit", (code, signal) => {
      this.flushLine(labelForExit(code, signal));
      this.exited = true;
      this.exitDescription = `code=${code ?? "null"} signal=${signal ?? "null"}`;
      this.logger.info("rechat process exited", {
        pid: child.pid,
        code,
        signal,
      });
      this.closeStdoutStream();
      this.resolveExit?.();
    });
    this.logger.info("rechat process started", {
      pid: child.pid,
      port: spec.port,
      executable: spec.exePath,
    });
  }

  async waitForReady(origin: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.spawnError) {
        throw new Error(`无法启动 rechat：${this.spawnError.message}`);
      }
      if (this.exited) {
        throw new Error(
          `rechat 在启动阶段退出（${this.exitDescription}）${this.tailHint()}`,
        );
      }
      if (await probeHealth(origin, 1200)) return;
      await delay(180);
    }
    throw new Error(`rechat 未在 ${Math.round(timeoutMs / 1000)} 秒内就绪${this.tailHint()}`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    if (!this.exited) {
      try {
        child.kill();
      } catch {
        // Fall through to taskkill.
      }
      await Promise.race([this.exitPromise, delay(1200)]);
      if (!this.exited && child.pid) {
        forceKillTreeSync(child.pid);
        await Promise.race([this.exitPromise, delay(1500)]);
      }
    }
    this.closeStdoutStream();
  }

  /** Best-effort synchronous cleanup for process exit handlers. */
  killSync(): void {
    const child = this.child;
    if (!child || this.exited) {
      this.child = undefined;
      this.closeStdoutStream();
      return;
    }
    const pid = child.pid;
    try {
      child.kill();
    } catch {
      // Fall through to taskkill.
    }
    if (pid && !this.exited) forceKillTreeSync(pid);
    this.exited = true;
    this.child = undefined;
    this.closeStdoutStream();
  }

  private tailHint(): string {
    const tail = this.tailLines(4);
    if (tail.length === 0) {
      return this.stdoutLogPath ? `，详见 ${this.stdoutLogPath}` : "";
    }
    return `，日志末尾：${tail.join(" | ")}`;
  }

  private consumeLines(label: string, text: string): void {
    this.lineBuffer += text;
    const parts = this.lineBuffer.split(/\r?\n|\r/);
    this.lineBuffer = parts.pop() ?? "";
    for (const raw of parts) {
      const line = stripAnsi(raw).trim();
      if (!line) continue;
      this.lastLines.push(`${label}: ${line.slice(0, 800)}`);
      if (this.lastLines.length > 40) this.lastLines.shift();
    }
    if (this.lineBuffer.length > 64 * 1024) this.flushLine(label);
  }

  private flushLine(label: string): void {
    const line = stripAnsi(this.lineBuffer).trim();
    this.lineBuffer = "";
    if (!line) return;
    this.lastLines.push(`${label}: ${line.slice(0, 800)}`);
    if (this.lastLines.length > 40) this.lastLines.shift();
  }

  private closeStdoutStream(): void {
    const stream = this.stdoutStream;
    this.stdoutStream = undefined;
    if (stream) {
      stream.end();
    }
  }
}

function labelForExit(code: number | null, signal: NodeJS.Signals | null): string {
  return `exit code=${code ?? "null"} signal=${signal ?? "null"}`;
}

export interface InitializeConfigSpec {
  exePath: string;
  configPath: string;
  stdoutLogPath: string;
  logger: LoggerLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Lets rechat create its own default configuration at its executable directory
 * when config.toml is missing. The helper uses rechat's normal data and log
 * locations and is stopped as soon as a parseable config appears.
 */
export async function initializeRechatConfig(spec: InitializeConfigSpec): Promise<void> {
  const timeoutMs = spec.timeoutMs ?? 20_000;
  const port = await getFreePort();
  const processHandle = new RechatProcess(spec.logger);
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    void processHandle.stop();
  };
  spec.signal?.addEventListener("abort", onAbort, { once: true });
  processHandle.start({
    exePath: spec.exePath,
    port,
    stdoutLogPath: spec.stdoutLogPath,
  });
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (aborted || spec.signal?.aborted) {
        throw new RechatConfigError("rechat 配置初始化已取消");
      }
      if (fs.existsSync(spec.configPath)) {
        try {
          const text = fs.readFileSync(spec.configPath, "utf8");
          if (hasUsableBilibiliConfig(text)) {
            spec.logger.info("rechat generated default config", {
              path: spec.configPath,
            });
            return;
          }
        } catch {
          // The file is being written; retry on the next tick.
        }
      }
      if (!processHandle.isRunning) {
        throw new RechatConfigError(
          `rechat 未能生成默认配置${processHandle.tailLines(4).length > 0 ? `：${processHandle.tailLines(4).join(" | ")}` : ""}`,
        );
      }
      await delay(150);
    }
    throw new RechatConfigError("等待 rechat 生成默认配置超时");
  } finally {
    spec.signal?.removeEventListener("abort", onAbort);
    await processHandle.stop();
  }
}
