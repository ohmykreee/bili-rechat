import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { SpeedtestResult } from "../shared/types";
import type { LoggerLike } from "./logger";

export const CFST_DOWNLOAD_URL =
  "https://speed.cloudflare.com/__down?bytes=10000000";
export const DEFAULT_SPEEDTEST_TIMEOUT_MS = 8_000;

export class SpeedtestError extends Error {
  override name = "SpeedtestError";
}

export interface CfstCandidate {
  ip: string;
  latencyMs: number;
  downloadMbps: number;
  colo: string;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Parses the CSV written by XIU2/CloudflareSpeedTest. The file has a header
 * and one row per candidate: IP, sent, received, loss, latency, download MB/s,
 * region code. Rows are sorted by download speed, then latency.
 */
export function parseCfstCsv(csv: string): CfstCandidate[] {
  const candidates: CfstCandidate[] = [];
  const lines = csv.replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = parseCsvLine(line).map((field) => field.trim());
    if (fields.length < 6) continue;
    const ip = fields[0] ?? "";
    if (net.isIP(ip) === 0) continue;
    const latencyMs = Number(fields[4]);
    const downloadMbps = Number(fields[5]);
    const colo = fields[6] ?? "";
    if (
      !Number.isFinite(latencyMs) ||
      !Number.isFinite(downloadMbps) ||
      latencyMs < 0 ||
      downloadMbps <= 0
    ) {
      continue;
    }
    candidates.push({ ip, latencyMs, downloadMbps, colo });
  }
  candidates.sort(
    (left, right) =>
      right.downloadMbps - left.downloadMbps ||
      left.latencyMs - right.latencyMs ||
      left.ip.localeCompare(right.ip),
  );
  return candidates;
}

export interface CfstRunOptions {
  cfstPath: string;
  ipListPath: string;
  workDir: string;
  timeoutMs?: number;
  downloadUrl?: string;
  signal?: AbortSignal;
}

const CFST_HEADLESS_ARGS = [
  "-n",
  "600",
  "-t",
  "1",
  "-dn",
  "1",
  "-dt",
  "1",
  "-tl",
  "400",
  "-sl",
  "0.1",
  "-p",
  "3",
] as const;

function parseToolVersion(output: string): string {
  const match = /CloudflareSpeedTest\s+(v[0-9][0-9A-Za-z._-]*)/i.exec(output);
  return `XIU2/CloudflareSpeedTest ${match?.[1] ?? "v2.3.5"}`;
}

export async function runCfstSpeedtest(
  options: CfstRunOptions,
): Promise<SpeedtestResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPEEDTEST_TIMEOUT_MS;
  if (options.signal?.aborted) {
    throw new SpeedtestError("CloudflareSpeedTest 已取消");
  }
  if (!fs.existsSync(options.cfstPath)) {
    throw new SpeedtestError(`找不到 CloudflareSpeedTest：${options.cfstPath}`);
  }
  if (!fs.existsSync(options.ipListPath)) {
    throw new SpeedtestError(`找不到 Cloudflare IP 列表：${options.ipListPath}`);
  }
  fs.mkdirSync(options.workDir, { recursive: true });
  const csvPath = path.join(options.workDir, "cfst-result.csv");
  fs.rmSync(csvPath, { force: true });

  const args = [
    ...CFST_HEADLESS_ARGS,
    "-url",
    options.downloadUrl ?? CFST_DOWNLOAD_URL,
    "-f",
    options.ipListPath,
    "-o",
    csvPath,
  ];
  const child = spawn(options.cfstPath, args, {
    cwd: options.workDir,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let outputTail = "";
  const collect = (chunk: Buffer | string): void => {
    outputTail += chunk.toString();
    if (outputTail.length > 24_000) outputTail = outputTail.slice(-12_000);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const exitResult = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
    aborted: boolean;
    spawnError?: Error;
  }>((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const finish = (value: {
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      aborted: boolean;
      spawnError?: Error;
    }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const terminate = (): void => {
      try {
        child.kill();
      } catch {
        // The exit handler will settle the promise.
      }
      setTimeout(() => {
        finish({
          code: null,
          signal: "SIGKILL",
          timedOut,
          aborted,
        });
      }, 1500).unref();
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    child.once("error", (error) => {
      finish({ code: null, signal: null, timedOut, aborted, spawnError: error });
    });
    child.once("exit", (code, signal) => {
      finish({ code, signal, timedOut, aborted });
    });
  });

  if (exitResult.aborted) {
    throw new SpeedtestError("CloudflareSpeedTest 已取消");
  }
  if (exitResult.spawnError) {
    throw new SpeedtestError(
      `无法启动 CloudflareSpeedTest：${exitResult.spawnError.message}`,
    );
  }
  if (exitResult.timedOut) {
    throw new SpeedtestError(`CloudflareSpeedTest 超过 ${Math.round(timeoutMs / 1000)} 秒未完成`);
  }
  if (!fs.existsSync(csvPath)) {
    const tail = outputTail
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .split(/[\r\n]+/)
      .filter(Boolean)
      .slice(-3)
      .join(" | ");
    throw new SpeedtestError(
      `CloudflareSpeedTest 未生成结果${tail ? `：${tail.slice(0, 400)}` : ""}`,
    );
  }
  const candidates = parseCfstCsv(fs.readFileSync(csvPath, "utf8"));
  const best = candidates[0];
  if (!best) {
    throw new SpeedtestError("CloudflareSpeedTest 未找到可用 IP");
  }
  return {
    ip: best.ip,
    latencyMs: best.latencyMs,
    downloadMbps: best.downloadMbps,
    colo: best.colo,
    testedAt: new Date().toISOString(),
    tool: parseToolVersion(outputTail),
  };
}

interface SpeedtestCacheFile {
  version: 1;
  savedAt: string;
  result: SpeedtestResult;
}

function isSpeedtestResult(value: unknown): value is SpeedtestResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.ip === "string" &&
    net.isIP(result.ip) !== 0 &&
    typeof result.latencyMs === "number" &&
    Number.isFinite(result.latencyMs) &&
    result.latencyMs >= 0 &&
    typeof result.downloadMbps === "number" &&
    Number.isFinite(result.downloadMbps) &&
    result.downloadMbps > 0 &&
    typeof result.colo === "string" &&
    typeof result.testedAt === "string" &&
    typeof result.tool === "string"
  );
}

export function saveCachedSpeedtest(cacheFile: string, result: SpeedtestResult): void {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const payload: SpeedtestCacheFile = {
      version: 1,
      savedAt: new Date().toISOString(),
      result,
    };
    fs.writeFileSync(cacheFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    // The cache is only a fallback.
  }
}

export function loadCachedSpeedtest(
  cacheFile: string,
  maxAgeMs = 14 * 24 * 60 * 60 * 1000,
): SpeedtestResult | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
    if (raw.version !== 1 || !isSpeedtestResult(raw.result)) return null;
    if (typeof raw.savedAt !== "string") return null;
    const savedAt = Date.parse(raw.savedAt);
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > maxAgeMs) return null;
    return raw.result as SpeedtestResult;
  } catch {
    return null;
  }
}

export interface SpeedtestWithCacheOptions extends CfstRunOptions {
  cacheFile: string;
  skip?: boolean;
  logger: LoggerLike;
}

export interface SpeedtestOutcome {
  result: SpeedtestResult | null;
  source: "fresh" | "cache" | "direct" | "skipped";
  detail: string;
}

export async function runSpeedtestWithCache(
  options: SpeedtestWithCacheOptions,
): Promise<SpeedtestOutcome> {
  const cached = loadCachedSpeedtest(options.cacheFile);
  if (options.skip) {
    return cached
      ? {
          result: cached,
          source: "skipped",
          detail: `已跳过测速，使用缓存 IP ${cached.ip}`,
        }
      : { result: null, source: "skipped", detail: "已跳过测速，使用系统 DNS 直连签名服务" };
  }
  try {
    const result = await runCfstSpeedtest(options);
    saveCachedSpeedtest(options.cacheFile, result);
    options.logger.info("speedtest selected cloudflare ip", {
      ip: result.ip,
      latency_ms: result.latencyMs,
      download_mbps: result.downloadMbps,
      colo: result.colo,
    });
    return {
      result,
      source: "fresh",
      detail: `${result.ip} · ${result.latencyMs.toFixed(1)} ms · ${result.downloadMbps.toFixed(1)} MB/s`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.logger.warn("speedtest failed", { error: message });
    if (cached) {
      return {
        result: cached,
        source: "cache",
        detail: `测速失败，回退到缓存 IP ${cached.ip}`,
      };
    }
    return {
      result: null,
      source: "direct",
      detail: "测速失败，使用系统 DNS 直连签名服务",
    };
  }
}
