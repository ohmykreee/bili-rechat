import fs from "node:fs";
import path from "node:path";
import type { LaunchOptions } from "../shared/types";

export const DEFAULT_APP_ID = "1800837288258";
export const DEFAULT_SIGN_ORIGIN = "https://rechat.kre3.net";
export const DEFAULT_SIGN_PATH = "/sign/bopen";
export const DATA_FOLDER_NAME = "electron_data";

type LaunchKey = "rechat-bin" | "data-folder" | "code";

const LAUNCH_KEYS: readonly LaunchKey[] = ["rechat-bin", "data-folder", "code"];

const ENV_NAMES: Record<LaunchKey, readonly string[]> = {
  "rechat-bin": ["BILI_RECHAT_BIN", "RECHAT_BIN"],
  "data-folder": ["BILI_RECHAT_DATA_FOLDER", "DATA_FOLDER"],
  code: ["BILI_RECHAT_CODE", "RECHAT_CODE", "CODE"],
};

const RECHAT_CANDIDATES = ["live-rechat.exe", "bili-rechat.exe"] as const;

export class LaunchOptionError extends Error {
  override name = "LaunchOptionError";
}

function normalizeKey(raw: string): LaunchKey | undefined {
  const key = raw
    .trim()
    .replace(/^--?/, "")
    .toLowerCase()
    .replace(/_/g, "-");
  return (LAUNCH_KEYS as readonly string[]).includes(key)
    ? (key as LaunchKey)
    : undefined;
}

function readEnv(env: NodeJS.ProcessEnv, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function validateCode(raw: string): string {
  const code = raw.trim();
  if (!code) throw new LaunchOptionError("code 不能为空");
  if (code.length > 256) throw new LaunchOptionError("code 过长");
  if (/[\u0000-\u001f\u007f]/.test(code)) {
    throw new LaunchOptionError("code 包含无效字符");
  }
  return code;
}

/**
 * Reads the three supported launch values from the command line and environment.
 * Command-line values win over environment values. Both key=value and
 * --key=value forms are accepted, and the two keys that take paths also accept
 * --key <value>.
 */
export function readLaunchValues(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Partial<Record<LaunchKey, string>> {
  const values: Partial<Record<LaunchKey, string>> = {};
  const cliErrors = new Set<LaunchKey>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token) continue;
    const equals = token.indexOf("=");
    if (equals > 0) {
      const key = normalizeKey(token.slice(0, equals));
      if (!key) continue;
      const value = token.slice(equals + 1).trim();
      if (value) {
        values[key] = value;
        cliErrors.delete(key);
      } else {
        delete values[key];
        cliErrors.add(key);
      }
      continue;
    }
    const key = normalizeKey(token);
    if (!key) continue;
    const next = argv[index + 1];
    if (
      next !== undefined &&
      !next.startsWith("-") &&
      !next.includes("=") &&
      !normalizeKey(next)
    ) {
      const value = next.trim();
      if (value) {
        values[key] = value;
        cliErrors.delete(key);
      } else {
        delete values[key];
        cliErrors.add(key);
      }
      index += 1;
    } else {
      delete values[key];
      cliErrors.add(key);
    }
  }

  if (cliErrors.size > 0) {
    throw new LaunchOptionError(`启动参数缺少值：${[...cliErrors].join("、")}`);
  }
  for (const key of LAUNCH_KEYS) {
    const cliValue = values[key];
    if (cliValue !== undefined) {
      continue;
    }
    const envValue = readEnv(env, ENV_NAMES[key]);
    if (envValue) values[key] = envValue;
  }
  return values;
}

export function resolveLaunchOptions(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  exeDir: string,
): LaunchOptions {
  const absoluteExeDir = path.resolve(exeDir);
  const values = readLaunchValues(argv, env);
  const code = values.code !== undefined ? validateCode(values.code) : undefined;

  const dataFolder = values["data-folder"];
  const dataDir = dataFolder
    ? path.resolve(absoluteExeDir, dataFolder)
    : path.join(absoluteExeDir, DATA_FOLDER_NAME);
  if (fs.existsSync(dataDir) && !fs.statSync(dataDir).isDirectory()) {
    throw new LaunchOptionError(`data-folder 不是目录：${dataDir}`);
  }

  let rechatBin: string;
  if (values["rechat-bin"]) {
    rechatBin = path.resolve(absoluteExeDir, values["rechat-bin"]);
    if (!fs.existsSync(rechatBin) || !fs.statSync(rechatBin).isFile()) {
      throw new LaunchOptionError(`找不到 rechat-bin：${rechatBin}`);
    }
  } else {
    const candidates = RECHAT_CANDIDATES.map((name) =>
      path.join(absoluteExeDir, name),
    );
    const found = candidates.find(
      (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    );
    if (!found) {
      throw new LaunchOptionError(
        `未在程序目录找到 live-rechat.exe 或 bili-rechat.exe，请用 rechat-bin 指定 rechat 程序路径`,
      );
    }
    rechatBin = found;
  }

  const options: LaunchOptions = {
    exeDir: absoluteExeDir,
    dataDir,
    rechatBin,
  };
  if (code !== undefined) options.code = code;
  return options;
}
