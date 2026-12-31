import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SpeedtestResult } from "../src/shared/types";
import { silentLogger } from "../src/main/logger";
import {
  DEFAULT_SPEEDTEST_TIMEOUT_MS,
  loadCachedSpeedtest,
  parseCfstCsv,
  runCfstSpeedtest,
  runSpeedtestWithCache,
  saveCachedSpeedtest,
  SpeedtestError,
} from "../src/main/speedtest";

const tempDirs: string[] = [];
const RESULT: SpeedtestResult = {
  ip: "172.67.91.181",
  latencyMs: 11.8,
  downloadMbps: 24.97,
  colo: "HKG",
  testedAt: "2026-12-31T07:00:00.000Z",
  tool: "XIU2/CloudflareSpeedTest v2.3.5",
};

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-rechat-speedtest-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CloudflareSpeedTest CSV parsing", () => {
  it("parses the result rows and sorts by download speed", () => {
    const csv = [
      "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码",
      "172.67.91.181,2,2,0.00,11.80,24.97,HKG",
      "172.67.8.207,2,2,0.00,11.69,21.23,HKG",
      "108.162.208.1,1,1,0.00,10.19,34.56,HKG",
      "not-an-ip,1,1,0,10,99,HKG",
      "172.67.1.1,1,1,0,10,0.00,HKG",
      "172.67.1.2,1,1,0,-1,10,HKG",
      "broken row",
    ].join("\r\n");
    const parsed = parseCfstCsv(`\uFEFF${csv}`);
    expect(parsed.map((row) => row.ip)).toEqual([
      "108.162.208.1",
      "172.67.91.181",
      "172.67.8.207",
    ]);
    expect(parsed[0]).toEqual({
      ip: "108.162.208.1",
      latencyMs: 10.19,
      downloadMbps: 34.56,
      colo: "HKG",
    });
  });

  it("returns no candidates for an empty or header-only file", () => {
    expect(parseCfstCsv("")).toEqual([]);
    expect(parseCfstCsv("IP 地址,已发送\n")).toEqual([]);
  });
});

describe("speedtest cache and fallback", () => {
  it("uses an 8 second default timeout", () => {
    expect(DEFAULT_SPEEDTEST_TIMEOUT_MS).toBe(8_000);
  });

  it("saves and loads a fresh cached result", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "speedtest.json");
    saveCachedSpeedtest(file, RESULT);
    expect(loadCachedSpeedtest(file)).toEqual(RESULT);
    expect(loadCachedSpeedtest(path.join(dir, "missing.json"))).toBeNull();
  });

  it("rejects malformed, invalid-IP and expired cache entries", () => {
    const dir = makeTempDir();
    const file = path.join(dir, "speedtest.json");
    fs.writeFileSync(file, "{bad json");
    expect(loadCachedSpeedtest(file)).toBeNull();

    fs.writeFileSync(
      file,
      JSON.stringify({ version: 1, savedAt: new Date().toISOString(), result: { ...RESULT, ip: "bad" } }),
    );
    expect(loadCachedSpeedtest(file)).toBeNull();

    saveCachedSpeedtest(file, RESULT);
    const payload = JSON.parse(fs.readFileSync(file, "utf8"));
    payload.savedAt = "2020-01-01T00:00:00.000Z";
    fs.writeFileSync(file, JSON.stringify(payload));
    expect(loadCachedSpeedtest(file)).toBeNull();
  });

  it("falls back to a cached IP when the speedtest cannot start", async () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, "speedtest.json");
    saveCachedSpeedtest(cacheFile, RESULT);
    const outcome = await runSpeedtestWithCache({
      cfstPath: path.join(dir, "missing-cfst.exe"),
      ipListPath: path.join(dir, "missing-ip.txt"),
      workDir: dir,
      cacheFile,
      logger: silentLogger,
    });
    expect(outcome.source).toBe("cache");
    expect(outcome.result).toEqual(RESULT);
  });

  it("can skip the speedtest while still using a cached IP", async () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, "speedtest.json");
    saveCachedSpeedtest(cacheFile, RESULT);
    const cached = await runSpeedtestWithCache({
      cfstPath: path.join(dir, "missing"),
      ipListPath: path.join(dir, "missing"),
      workDir: dir,
      cacheFile,
      skip: true,
      logger: silentLogger,
    });
    expect(cached).toMatchObject({ source: "skipped", result: RESULT });

    const direct = await runSpeedtestWithCache({
      cfstPath: path.join(dir, "missing"),
      ipListPath: path.join(dir, "missing"),
      workDir: dir,
      cacheFile: path.join(dir, "missing-cache.json"),
      skip: true,
      logger: silentLogger,
    });
    expect(direct).toMatchObject({ source: "skipped", result: null });
  });

  it("refuses to run without binaries or after cancellation", async () => {
    const dir = makeTempDir();
    await expect(
      runCfstSpeedtest({
        cfstPath: path.join(dir, "missing.exe"),
        ipListPath: path.join(dir, "missing.txt"),
        workDir: dir,
      }),
    ).rejects.toBeInstanceOf(SpeedtestError);

    const abort = new AbortController();
    abort.abort();
    await expect(
      runCfstSpeedtest({
        cfstPath: path.join(dir, "missing.exe"),
        ipListPath: path.join(dir, "missing.txt"),
        workDir: dir,
        signal: abort.signal,
      }),
    ).rejects.toThrow(/已取消/);
  });
});
