import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LaunchOptionError,
  readLaunchValues,
  resolveLaunchOptions,
} from "../src/main/args";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-rechat-args-"));
  tempDirs.push(dir);
  return dir;
}

function touch(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("launch option parsing", () => {
  it("reads the LiveHime-style code argument and equals forms", () => {
    expect(readLaunchValues(["code=ABCDE12345"], {})).toEqual({
      code: "ABCDE12345",
    });
    expect(
      readLaunchValues(
        ["--code=XYZ", "--rechat-bin=C:\\apps\\bili-rechat.exe", "--data-folder=data"],
        {},
      ),
    ).toEqual({
      code: "XYZ",
      "rechat-bin": "C:\\apps\\bili-rechat.exe",
      "data-folder": "data",
    });
  });

  it("accepts space-separated values and ignores unrelated Electron switches", () => {
    const values = readLaunchValues(
      ["--inspect=0", ".", "--code", "SPACED", "--data-folder", "D:\\portable data"],
      {},
    );
    expect(values).toEqual({ code: "SPACED", "data-folder": "D:\\portable data" });
  });

  it("uses environment values as fallbacks and lets the command line win", () => {
    const env = {
      BILI_RECHAT_BIN: "env-rechat.exe",
      BILI_RECHAT_DATA_FOLDER: "env-data",
      BILI_RECHAT_CODE: "ENVCODE",
    };
    expect(readLaunchValues([], env)).toEqual({
      "rechat-bin": "env-rechat.exe",
      "data-folder": "env-data",
      code: "ENVCODE",
    });
    expect(
      readLaunchValues(["--code=CLICODE", "data-folder=cli-data"], env),
    ).toEqual({
      "rechat-bin": "env-rechat.exe",
      "data-folder": "cli-data",
      code: "CLICODE",
    });
  });

  it("supports generic environment aliases", () => {
    expect(
      readLaunchValues([], {
        RECHAT_BIN: "bin.exe",
        DATA_FOLDER: "data",
        CODE: "GENERIC",
      }),
    ).toEqual({
      "rechat-bin": "bin.exe",
      "data-folder": "data",
      code: "GENERIC",
    });
  });

  it("rejects empty or invalid code values", () => {
    expect(() => readLaunchValues(["--code="], {})).toThrow(LaunchOptionError);
    const dir = makeTempDir();
    expect(() =>
      resolveLaunchOptions(["code=bad\ncode"], {}, dir),
    ).toThrow(/code 包含无效字符/);
    expect(() =>
      resolveLaunchOptions([`code=${"A".repeat(257)}`], {}, dir),
    ).toThrow(/code 过长/);
  });
});

describe("launch option resolution", () => {
  it("discovers live-rechat.exe before bili-rechat.exe in the exe directory", () => {
    const dir = makeTempDir();
    expect(() => resolveLaunchOptions([], {}, dir)).toThrow(/未在程序目录找到/);

    const bili = path.join(dir, "bili-rechat.exe");
    touch(bili);
    expect(resolveLaunchOptions([], {}, dir).rechatBin).toBe(bili);

    const live = path.join(dir, "live-rechat.exe");
    touch(live);
    expect(resolveLaunchOptions([], {}, dir).rechatBin).toBe(live);
  });

  it("resolves relative paths against the application directory", () => {
    const dir = makeTempDir();
    touch(path.join(dir, "rechat", "bili-rechat.exe"));
    const options = resolveLaunchOptions(
      [
        "--rechat-bin=rechat/bili-rechat.exe",
        "--data-folder=portable/data",
        "code=RELATIVE",
      ],
      {},
      dir,
    );
    expect(options).toEqual({
      exeDir: path.resolve(dir),
      dataDir: path.join(dir, "portable", "data"),
      rechatBin: path.join(dir, "rechat", "bili-rechat.exe"),
      code: "RELATIVE",
    });
  });

  it("defaults the data folder to electron_data next to the exe", () => {
    const dir = makeTempDir();
    touch(path.join(dir, "bili-rechat.exe"));
    const options = resolveLaunchOptions([], {}, dir);
    expect(options.dataDir).toBe(path.join(dir, "electron_data"));
    expect(options.code).toBeUndefined();
  });

  it("reports a missing explicit rechat binary", () => {
    const dir = makeTempDir();
    expect(() =>
      resolveLaunchOptions(["--rechat-bin=does-not-exist.exe"], {}, dir),
    ).toThrow(/找不到 rechat-bin/);
  });

  it("uses environment paths when no command-line path is given", () => {
    const dir = makeTempDir();
    touch(path.join(dir, "custom", "live-rechat.exe"));
    const options = resolveLaunchOptions([], {
      RECHAT_BIN: "custom/live-rechat.exe",
      DATA_FOLDER: "custom-data",
      CODE: "ENV123",
    }, dir);
    expect(options.rechatBin).toBe(path.join(dir, "custom", "live-rechat.exe"));
    expect(options.dataDir).toBe(path.join(dir, "custom-data"));
    expect(options.code).toBe("ENV123");
  });
});
